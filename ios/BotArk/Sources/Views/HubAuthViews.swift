import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

// MARK: - Auth UI Mode & Pure Visibility Helpers (Testable)

public enum HubAuthTabMode: String, CaseIterable, Identifiable, Sendable {
    case password = "password"
    case invite = "invite"

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .password: return "账号登录"
        case .invite: return "邀请激活"
        }
    }
}

/// Pure view-model helper so unit tests can assert OAuth default-hidden and forced password gate rules deterministically.
public enum HubAuthViewLogic {
    public static func visibleOAuthProviders(for methods: HubAuthMethodsInfo?) -> [HubOAuthProvider] {
        guard let methods else { return [] }
        return methods.oauthProviders
    }

    public static func shouldRenderOAuthSection(for methods: HubAuthMethodsInfo?) -> Bool {
        !visibleOAuthProviders(for: methods).isEmpty
    }

    public static func shouldBlockWorkspaceForPasswordChange(domain: HubDomainState?) -> Bool {
        domain?.isLockedForPasswordChange == true
    }
}

// MARK: - Structured Restricted Error Banner

struct HubAuthRestrictionBanner: View {
    let descriptor: HubAuthErrorDescriptor
    var onDismiss: (() -> Void)? = nil

    private var tint: Color {
        switch descriptor.tone {
        case .error: return ArkTheme.rose
        case .warning: return ArkTheme.amber
        case .info: return ArkTheme.accent
        }
    }

    private var iconName: String {
        switch descriptor.tone {
        case .error: return "xmark.shield.fill"
        case .warning: return "exclamationmark.triangle.fill"
        case .info: return "key.fill"
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: iconName)
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(tint)
                    .padding(.top, 1)
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(descriptor.title)
                            .font(ArkFont.semibold(13))
                            .foregroundStyle(.primary)
                        Spacer()
                        Text(descriptor.code.rawValue)
                            .font(ArkFont.mono(9.5))
                            .foregroundStyle(tint)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(tint.opacity(0.14), in: Capsule())
                    }
                    Text(descriptor.message)
                        .font(ArkFont.regular(12))
                        .foregroundStyle(.secondary)
                    if !descriptor.guidance.isEmpty {
                        Text(descriptor.guidance)
                            .font(ArkFont.medium(11.5))
                            .foregroundStyle(tint)
                    }
                }
                if let onDismiss {
                    Button(action: onDismiss) {
                        Image(systemName: "xmark")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(.secondary)
                            .padding(4)
                    }
                    .buttonStyle(.plain)
                }
            }
        }
        .padding(12)
        .background(tint.opacity(0.09), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(tint.opacity(0.28), lineWidth: 0.9)
        )
    }
}

// MARK: - Forced Password Change Gate (MUST_CHANGE_PASSWORD)

struct HubForceChangePasswordCard: View {
    @Bindable var hubStore: HubStore
    let user: HubUserView

    @State private var currentPassword = ""
    @State private var newPassword = ""
    @State private var confirmPassword = ""
    @State private var localValidationError: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HubAuthRestrictionBanner(
                descriptor: HubAuthErrorDescriptor.describe(rawCode: "MUST_CHANGE_PASSWORD")
            )

            VStack(alignment: .leading, spacing: 8) {
                Text("当前账号：\(user.email ?? user.username)")
                    .font(ArkFont.mono(11))
                    .foregroundStyle(.secondary)

                SecureField("当前密码（临时密码）", text: $currentPassword)
                    .textContentType(.password)
                    .textFieldStyle(.roundedBorder)

                SecureField("设置新密码（至少 10 位）", text: $newPassword)
                    .textContentType(.newPassword)
                    .textFieldStyle(.roundedBorder)

                SecureField("再次确认新密码", text: $confirmPassword)
                    .textContentType(.newPassword)
                    .textFieldStyle(.roundedBorder)

                if let localValidationError {
                    Text(localValidationError)
                        .font(ArkFont.regular(11.5))
                        .foregroundStyle(ArkTheme.rose)
                }

                HStack(spacing: 10) {
                    Button {
                        submitPasswordChange()
                    } label: {
                        Text(hubStore.isBusy ? "提交中..." : "修改密码并解锁会话")
                            .font(ArkFont.semibold(13))
                            .foregroundStyle(.white)
                            .frame(maxWidth: .infinity)
                            .frame(height: 38)
                            .background(ArkTheme.accent, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(hubStore.isBusy || currentPassword.isEmpty || newPassword.isEmpty || confirmPassword.isEmpty)

                    Button {
                        Task { await hubStore.logoutActiveDomain() }
                    } label: {
                        Text("退出")
                            .font(ArkFont.semibold(12.5))
                            .foregroundStyle(ArkTheme.rose)
                            .padding(.horizontal, 14)
                            .frame(height: 38)
                            .background(ArkTheme.rose.opacity(0.12), in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(hubStore.isBusy)
                }
            }
            .padding(14)
            .background(ArkTheme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(ArkTheme.hairline, lineWidth: 0.8))
        }
    }

    private func submitPasswordChange() {
        localValidationError = nil
        guard newPassword.count >= 10 else {
            localValidationError = "新密码长度不能少于 10 位。"
            return
        }
        guard newPassword == confirmPassword else {
            localValidationError = "两次输入的新密码不一致。"
            return
        }
        guard newPassword != currentPassword else {
            localValidationError = "新密码不能与当前临时密码相同。"
            return
        }
        let oldPwd = currentPassword
        let nextPwd = newPassword
        Task {
            let result = await hubStore.changePassword(currentPassword: oldPwd, newPassword: nextPwd)
            if result != nil {
                currentPassword = ""
                newPassword = ""
                confirmPassword = ""
            }
        }
    }
}

// MARK: - Unified Auto-Discover Login, Invite Activation & Dynamic Optional OAuth Sheet

struct HubAuthSignInSheet: View {
    @Bindable var hubStore: HubStore
    @Environment(\.dismiss) private var dismiss

    @State private var endpointUrl: String
    @State private var allowLoopbackHttp: Bool
    @State private var mode: HubAuthTabMode = .password
    @State private var identifier = ""
    @State private var password = ""
    @State private var inviteToken = ""
    @State private var inviteEmail = ""
    @State private var inviteUsername = ""
    @State private var inviteDisplayName = ""
    @State private var deviceName = "BotArk iOS"
    @State private var includeAttachmentRead = false
    @State private var localError: String?

    init(hubStore: HubStore, initialEndpointUrl: String? = nil, initialAllowLoopback: Bool = false) {
        self.hubStore = hubStore
        let prefill = initialEndpointUrl
            ?? hubStore.discoveredServer?.endpointUrl
            ?? hubStore.activeDomain?.profile.endpointUrl
            ?? "https://"
        let prefillLoopback = initialAllowLoopback
            || (hubStore.discoveredServer?.allowLoopbackHttp ?? hubStore.activeDomain?.profile.allowLoopbackHttp ?? false)
        _endpointUrl = State(initialValue: prefill)
        _allowLoopbackHttp = State(initialValue: prefillLoopback)
    }

    private var discovered: HubDiscoveredServer? {
        hubStore.discoveredServer
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    serverDiscoveryCard

                    if let restriction = hubStore.authRestriction {
                        HubAuthRestrictionBanner(descriptor: restriction)
                    } else if let err = localError ?? hubStore.lastError {
                        Text(err)
                            .font(ArkFont.regular(12))
                            .foregroundStyle(ArkTheme.rose)
                            .padding(12)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(ArkTheme.rose.opacity(0.08), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    }

                    if let discovered {
                        Picker("认证方式", selection: $mode) {
                            ForEach(HubAuthTabMode.allCases) { item in
                                Text(item.title).tag(item)
                            }
                        }
                        .pickerStyle(.segmented)

                        if mode == .password {
                            passwordLoginCard(discovered: discovered)
                        } else {
                            inviteRegisterCard(discovered: discovered)
                        }

                        // Strictly hidden when backend returns default empty `oauthProviders: []`.
                        if HubAuthViewLogic.shouldRenderOAuthSection(for: discovered.authMethods) {
                            dynamicOAuthCard(discovered: discovered)
                        }
                    }
                }
                .padding(.horizontal, 18)
                .padding(.vertical, 14)
            }
            .background(ArkTheme.canvas.ignoresSafeArea())
            .navigationTitle("登录 Rust Hub")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(String(localized: "Cancel")) { dismiss() }
                }
            }
        }
    }

    private var serverDiscoveryCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("1. 服务器地址与能力探测")
                .font(ArkFont.semibold(12))
                .foregroundStyle(.secondary)

            TextField("https://bots.example.com", text: $endpointUrl)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .keyboardType(.URL)
                .textFieldStyle(.roundedBorder)

            Toggle("仅允许本机回环 HTTP (127.0.0.1 / localhost)", isOn: $allowLoopbackHttp)
                .font(ArkFont.regular(12))

            Button {
                localError = nil
                Task {
                    _ = await hubStore.discoverServer(
                        endpointUrl: endpointUrl,
                        allowLoopbackHttp: allowLoopbackHttp
                    )
                }
            } label: {
                Text(hubStore.isBusy ? "探测中..." : "探测服务器能力 (/health + /auth/methods)")
                    .font(ArkFont.semibold(12.5))
                    .foregroundStyle(.white)
                    .frame(maxWidth: .infinity)
                    .frame(height: 36)
                    .background(ArkTheme.obsidian, in: Capsule())
            }
            .buttonStyle(.plain)
            .disabled(hubStore.isBusy || endpointUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

            if let discovered {
                HStack(spacing: 8) {
                    Image(systemName: "checkmark.seal.fill")
                        .foregroundStyle(ArkTheme.emerald)
                    VStack(alignment: .leading, spacing: 2) {
                        Text("\(discovered.serverInfo.hubId) · \(discovered.serverInfo.versionSummary)")
                            .font(ArkFont.mono(10.5))
                            .foregroundStyle(.primary)
                        Text("注册策略：\(discovered.authMethods.registrationPolicy.localizedLabel) · 外部 OAuth：\(discovered.authMethods.oauthEnabled ? discovered.authMethods.oauthProviders.map(\.displayName).joined(separator: "/") : "默认关闭")")
                            .font(ArkFont.regular(11))
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                }
                .padding(10)
                .background(ArkTheme.emerald.opacity(0.08), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            }
        }
        .padding(14)
        .background(ArkTheme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(ArkTheme.hairline, lineWidth: 0.8))
    }

    private func passwordLoginCard(discovered: HubDiscoveredServer) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("2. 邮箱或旧用户名 + 密码登录")
                .font(ArkFont.semibold(12))
                .foregroundStyle(.secondary)

            TextField("邮箱或旧用户名", text: $identifier)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .keyboardType(.emailAddress)
                .textContentType(.username)
                .textFieldStyle(.roundedBorder)

            SecureField("密码", text: $password)
                .textContentType(.password)
                .textFieldStyle(.roundedBorder)

            TextField("设备名称", text: $deviceName)
                .textFieldStyle(.roundedBorder)

            Toggle("按需申请附件读取权限 (attachment:read)", isOn: $includeAttachmentRead)
                .font(ArkFont.regular(12))

            Button {
                localError = nil
                Task {
                    let result = await hubStore.loginWithPassword(
                        discovered: discovered,
                        identifier: identifier,
                        password: password,
                        deviceName: deviceName,
                        includeAttachmentRead: includeAttachmentRead
                    )
                    if result != nil {
                        password = ""
                        dismiss()
                    }
                }
            } label: {
                Text(hubStore.isBusy ? "登录中..." : "登录并自动绑定账号域")
                    .font(ArkFont.semibold(13))
                    .foregroundStyle(.white)
                    .frame(maxWidth: .infinity)
                    .frame(height: 40)
                    .background(ArkTheme.accent, in: Capsule())
            }
            .buttonStyle(.plain)
            .disabled(hubStore.isBusy || identifier.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || password.isEmpty)
        }
        .padding(14)
        .background(ArkTheme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(ArkTheme.hairline, lineWidth: 0.8))
    }

    private func inviteRegisterCard(discovered: HubDiscoveredServer) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("2. 凭管理员邀请码受控激活")
                .font(ArkFont.semibold(12))
                .foregroundStyle(.secondary)

            if discovered.authMethods.registrationPolicy == .closed {
                HubAuthRestrictionBanner(
                    descriptor: HubAuthErrorDescriptor.describe(rawCode: "REGISTRATION_CLOSED")
                )
            }

            HStack(spacing: 8) {
                SecureField("管理员邀请码 (hubinv_...)", text: $inviteToken)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .textFieldStyle(.roundedBorder)
                    .onChange(of: inviteToken) { _, _ in
                        hubStore.clearInvitePreview()
                    }

                Button {
                    localError = nil
                    Task {
                        _ = await hubStore.previewInvite(
                            discovered: discovered,
                            inviteToken: inviteToken
                        )
                    }
                } label: {
                    Text("预检")
                        .font(ArkFont.semibold(12))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 12)
                        .frame(height: 34)
                        .background(ArkTheme.obsidian, in: Capsule())
                }
                .buttonStyle(.plain)
                .disabled(
                    hubStore.isBusy
                        || inviteToken.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                )
            }

            if let preview = hubStore.invitePreview, preview.valid {
                HStack(spacing: 8) {
                    Image(systemName: "checkmark.circle.fill")
                        .foregroundStyle(ArkTheme.emerald)
                    VStack(alignment: .leading, spacing: 2) {
                        Text("邀请码有效 · 角色：\(preview.role == .admin ? "管理员" : "成员") · 剩余次数：\(preview.remainingUses)/\(preview.maxUses)")
                            .font(ArkFont.medium(11.5))
                            .foregroundStyle(.primary)
                        if let expiresAtMs = preview.expiresAtMs {
                            let expiry = Date(timeIntervalSince1970: TimeInterval(expiresAtMs) / 1000)
                            Text("有效期至：\(expiry.formatted(date: .abbreviated, time: .shortened))")
                                .font(ArkFont.regular(10.5))
                                .foregroundStyle(.secondary)
                        }
                    }
                    Spacer()
                }
                .padding(10)
                .background(ArkTheme.emerald.opacity(0.08), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            }

            TextField("邮箱", text: $inviteEmail)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .keyboardType(.emailAddress)
                .textFieldStyle(.roundedBorder)

            TextField("用户名（可选）", text: $inviteUsername)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .textFieldStyle(.roundedBorder)

            TextField("显示名称（可选）", text: $inviteDisplayName)
                .textFieldStyle(.roundedBorder)

            SecureField("设置密码（至少 10 位）", text: $password)
                .textContentType(.newPassword)
                .textFieldStyle(.roundedBorder)

            Button {
                localError = nil
                guard password.count >= 10 else {
                    localError = "密码长度不能少于 10 位。"
                    return
                }
                Task {
                    let result = await hubStore.registerWithInvite(
                        discovered: discovered,
                        inviteToken: inviteToken,
                        email: inviteEmail,
                        username: inviteUsername,
                        password: password,
                        displayName: inviteDisplayName,
                        deviceName: deviceName,
                        includeAttachmentRead: includeAttachmentRead
                    )
                    if result != nil {
                        password = ""
                        inviteToken = ""
                        dismiss()
                    }
                }
            } label: {
                Text(hubStore.isBusy ? "激活中..." : "使用邀请码激活并登录")
                    .font(ArkFont.semibold(13))
                    .foregroundStyle(.white)
                    .frame(maxWidth: .infinity)
                    .frame(height: 40)
                    .background(ArkTheme.emerald, in: Capsule())
            }
            .buttonStyle(.plain)
            .disabled(
                hubStore.isBusy
                    || discovered.authMethods.registrationPolicy == .closed
                    || inviteToken.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    || (inviteEmail.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                        && inviteUsername.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    || password.isEmpty
            )
        }
        .padding(14)
        .background(ArkTheme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(ArkTheme.hairline, lineWidth: 0.8))
    }

    private func dynamicOAuthCard(discovered: HubDiscoveredServer) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("可选外部 OAuth 登录（PKCE · 默认拒绝未受邀账号）")
                .font(ArkFont.semibold(11.5))
                .foregroundStyle(.secondary)

            ForEach(HubAuthViewLogic.visibleOAuthProviders(for: discovered.authMethods)) { provider in
                Button {
                    localError = nil
                    let trimmedInvite = inviteToken.trimmingCharacters(in: .whitespacesAndNewlines)
                    if mode == .invite && trimmedInvite.isEmpty {
                        localError = "请先输入管理员邀请码并预检有效性，再使用外部 OAuth 激活。"
                        return
                    }
                    Task {
                        let result = await hubStore.signInWithOAuth(
                            discovered: discovered,
                            provider: provider,
                            inviteToken: mode == .invite ? trimmedInvite : nil,
                            deviceName: deviceName,
                            includeAttachmentRead: includeAttachmentRead
                        )
                        if result != nil {
                            dismiss()
                        }
                    }
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: provider.symbolName)
                            .font(.system(size: 14, weight: .semibold))
                        Text("使用 \(provider.displayName) 继续")
                            .font(ArkFont.semibold(13))
                    }
                    .foregroundStyle(.primary)
                    .frame(maxWidth: .infinity)
                    .frame(height: 40)
                    .background(ArkTheme.subtleFill, in: Capsule())
                    .overlay(Capsule().strokeBorder(ArkTheme.hairline, lineWidth: 0.9))
                }
                .buttonStyle(.plain)
                .disabled(hubStore.isBusy)
            }
        }
        .padding(14)
        .background(ArkTheme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(ArkTheme.hairline, lineWidth: 0.8))
    }
}

// MARK: - Self Pairing Challenge Sheet (POST /api/hub/v1/auth/pairing/challenges)

struct HubSelfPairingSheet: View {
    @Bindable var hubStore: HubStore
    @Environment(\.dismiss) private var dismiss

    @State private var challenge: HubSelfPairingChallenge?
    @State private var copied = false

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 14) {
                Text("为本人其他设备签发一次性配对码（强绑当前账号域，权限不超出本设备）。")
                    .font(ArkFont.regular(12.5))
                    .foregroundStyle(.secondary)

                if let challenge {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("一次性配对票据（仅展示一次）")
                            .font(ArkFont.semibold(11.5))
                            .foregroundStyle(.secondary)
                        Text(challenge.pairingToken)
                            .font(ArkFont.mono(11.5))
                            .textSelection(.enabled)
                            .padding(10)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(ArkTheme.subtleFill, in: RoundedRectangle(cornerRadius: 10, style: .continuous))

                        Button {
                            #if canImport(UIKit)
                            UIPasteboard.general.string = challenge.pairingToken
                            #endif
                            copied = true
                        } label: {
                            Label(copied ? "已复制配对票据" : "复制配对票据", systemImage: copied ? "checkmark" : "doc.on.doc")
                                .font(ArkFont.semibold(12.5))
                                .foregroundStyle(.white)
                                .frame(maxWidth: .infinity)
                                .frame(height: 38)
                                .background(ArkTheme.accent, in: Capsule())
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(14)
                    .background(ArkTheme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                } else {
                    Button {
                        Task {
                            challenge = await hubStore.issueSelfPairingChallenge()
                        }
                    } label: {
                        Text(hubStore.isBusy ? "生成中..." : "生成一次性配对码")
                            .font(ArkFont.semibold(13))
                            .foregroundStyle(.white)
                            .frame(maxWidth: .infinity)
                            .frame(height: 40)
                            .background(ArkTheme.obsidian, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(hubStore.isBusy)
                }

                Spacer()
            }
            .padding(18)
            .background(ArkTheme.canvas.ignoresSafeArea())
            .navigationTitle("自助签发设备配对码")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(String(localized: "Close")) { dismiss() }
                }
            }
        }
    }
}
