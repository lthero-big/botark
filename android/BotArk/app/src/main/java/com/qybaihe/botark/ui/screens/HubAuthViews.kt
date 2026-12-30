package com.qybaihe.botark.ui.screens

import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.browser.customtabs.CustomTabsIntent
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import com.qybaihe.botark.service.ClockSkew
import com.qybaihe.botark.service.DirectDmUnsupported
import com.qybaihe.botark.service.HubAuthErrorCode
import com.qybaihe.botark.service.HubAuthMethods
import com.qybaihe.botark.service.HubAuthRejected
import com.qybaihe.botark.service.HubClient
import com.qybaihe.botark.service.HubConfigConflictException
import com.qybaihe.botark.service.HubDiscoveryResult
import com.qybaihe.botark.service.HubRejected
import com.qybaihe.botark.service.InvalidPairing
import com.qybaihe.botark.service.MISSING_AUTH_VERSION_QUEUE_NOTICE
import com.qybaihe.botark.service.MainSessionAuthRequired
import com.qybaihe.botark.service.MustChangePassword
import com.qybaihe.botark.service.NODE_NOTICE
import com.qybaihe.botark.service.NodeOffline
import com.qybaihe.botark.service.OAuthProvider
import com.qybaihe.botark.service.PairingChallengeResult
import com.qybaihe.botark.service.RevocationReason
import com.qybaihe.botark.service.Revoked
import com.qybaihe.botark.service.Unauthorized
import com.qybaihe.botark.service.canonicalizeAuthErrorCode
import com.qybaihe.botark.service.describeHubAuthError
import com.qybaihe.botark.tr
import kotlinx.coroutines.CancellationException

internal enum class HubConnectMode {
    LOGIN,
    INVITE,
    LEGACY_MANUAL
}

internal enum class HubAccountAuthMode {
    PASSWORD,
    INVITE,
    PAIRING
}

internal fun launchCustomTab(context: Context, url: String) {
    val uri = Uri.parse(url)
    val customTabsIntent = CustomTabsIntent.Builder()
        .setShowTitle(true)
        .build()
    if (context !is Activity) {
        customTabsIntent.intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    }
    runCatching {
        customTabsIntent.launchUrl(context, uri)
    }.onFailure {
        val fallback = Intent(Intent.ACTION_VIEW, uri).apply {
            if (context !is Activity) addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(fallback)
    }
}

internal fun describeHubFailure(error: Exception, client: HubClient? = null): String = when {
    error is CancellationException -> throw error
    error is MustChangePassword -> describeHubAuthError(HubAuthErrorCode.MUST_CHANGE_PASSWORD).summary
    error is Revoked -> when (error.reason) {
        RevocationReason.USER_DISABLED -> describeHubAuthError(HubAuthErrorCode.USER_DISABLED).summary
        RevocationReason.FORCE_LOGOUT -> "管理员已强制下线此账号，已清退当前服务器本机凭据、缓存与待发队列，请重新登录。"
        RevocationReason.DEVICE_REVOKED -> describeHubAuthError(HubAuthErrorCode.DEVICE_REVOKED).summary
    }
    error is HubConfigConflictException -> {
        val latest = error.latestValue?.takeIf { it.isNotBlank() && "::" !in it }
        if (latest != null) tr("服务器配置已在其他设备更新（当前为「$latest」），已刷新最新状态，请确认后再保存。")
        else tr("服务器配置已在其他设备更新，已刷新最新状态，请确认后再保存。")
    }
    error is HubRejected && error.errorCode?.trim()?.uppercase() == "CONFIG_VERSION_CONFLICT" ->
        tr("服务器配置已在其他设备更新，已刷新最新状态，请确认后再保存。")
    error is HubRejected && error.errorCode?.trim()?.uppercase() == "LAST_BOT_GROUP" ->
        tr("至少保留一个分组，无法删除最后一个分组。")
    error is HubRejected && error.errorCode?.trim()?.uppercase() == "BOT_GROUP_DELETED" ->
        tr("该分组已被删除，请刷新分组列表。")
    error is HubRejected && error.errorCode?.trim()?.uppercase() == "BOT_GROUP_LIMIT_REACHED" ->
        tr("分组数量已达上限，无法继续新建分组。")
    error is HubRejected && error.errorCode?.trim()?.uppercase() == "ISOLATED_ACCOUNT_DENIED" ->
        tr("跨账号访问已拒绝：该 Bot 仅限所属账号本人使用。")
    error is HubRejected && error.errorCode?.trim()?.uppercase() == "COLLAB_PERMISSION_REVOKED" ->
        tr("该 Bot 已禁用或授权已撤销，无法发起私聊。")
    error is HubRejected && error.errorCode?.trim()?.uppercase() in setOf(
        "TARGET_NO_ISOLATED_SESSION",
        "CAPABILITY_RESTRICTED_MANUAL_BRIDGE"
    ) ->
        tr("该本地 Bot 暂无隔离远程通道，请在本机桌面端或官方网页使用。")
    error is HubRejected && error.errorCode?.trim()?.uppercase() in setOf(
        "MAIN_SESSION_NOT_AUTHORIZED",
        "MAIN_SESSION_AUTH_REQUIRED"
    ) ->
        tr("该 Bot 尚未开启主会话跨端直聊授权，需在 Mac 端逐 Bot 开启。")
    error is HubRejected && error.errorCode?.trim()?.uppercase() == "MAIN_SESSION_AUTOMATION_FORBIDDEN" ->
        tr("主会话跨端直聊仅限本人在规范私聊中手动发送，已拒绝自动化或跨会话触发。")
    error is HubRejected && error.errorCode?.trim()?.uppercase() == "MAIN_SESSION_AGENT_MISMATCH" ->
        tr("桌面端当前绑定的 Bot 身份与授权记录不一致，请在桌面端重新确认授权。")
    error is HubRejected && error.errorCode?.trim()?.uppercase() == "MAIN_SESSION_SHARED_SCOPE_FORBIDDEN" ->
        tr("主会话跨端直聊仅限本人私有（仅本人）Bot，共享工作区或多人会话禁止使用。")
    error is HubRejected && error.errorCode?.trim()?.uppercase() == "MAIN_SESSION_AUTH_REVOKED" ->
        tr("该 Bot 的主会话跨端直聊授权已被撤销，当前任务已停止。")
    error is HubRejected && error.errorCode?.trim()?.uppercase() == "MAIN_SESSION_AUTH_VERSION_MISSING" ->
        tr(MISSING_AUTH_VERSION_QUEUE_NOTICE)
    error is HubRejected && error.errorCode?.trim()?.uppercase() == "MAIN_SESSION_AUTH_VERSION_CHANGED" ->
        tr("该 Bot 的主会话跨端直聊授权版本已变更，已清理旧授权期间未发送的待发消息。")
    error is HubRejected && error.errorCode?.trim()?.uppercase() == "MAIN_SESSION_BUSY" ->
        tr("该 Grok Bot 官方主会话正忙于另一轮消息，未重复发送，请稍后重试。")
    error is HubRejected && error.errorCode?.trim()?.uppercase() == "MAIN_SESSION_SEND_STATUS_UNKNOWN" ->
        tr("桌面重启前该消息的投递状态不明，为避免重复发送已停止，请确认后手动重发。")
    error is HubRejected && error.errorCode?.trim()?.uppercase() == "SECRET_REJECTED" ->
        tr("消息内容包含疑似密钥或敏感凭据，已被服务器拒绝发送，不影响其他会话。")
    error is MainSessionAuthRequired ->
        tr("需在 Mac 端开启主会话直聊授权")
    error is HubAuthRejected -> {
        val safeDetail = error.errorMessage?.takeUnless { "::" in it || error.authCode == HubAuthErrorCode.FORBIDDEN }
        describeHubAuthError(error.authCode, safeDetail, error.status).summary
    }
    error is ClockSkew -> "设备时钟偏差过大，请校时。"
    error is InvalidPairing -> "配对码无效、已过期或已使用，请获取新码。"
    error is DirectDmUnsupported -> tr("该本地 Bot 仅支持目录同步与本机/官网桥接，暂不支持手机远程直聊。")
    error is NodeOffline -> NODE_NOTICE + if (error.queueable) "本地任务可排队，尚未提交。" else "请在桌面上线后重试。"
    error is Unauthorized -> describeHubAuthError(
        canonicalizeAuthErrorCode(error.errorCode, 401),
        error.errorMessage?.takeUnless { "::" in it },
        401
    ).summary
    error is HubRejected && error.status == 404 ->
        tr("未找到目标 Bot 或任务，请刷新列表后重试。")
    error is HubRejected && error.status == 403 ->
        tr("权限不足。读取图片需授权 attachment:read，或核对账号与写入权限。")
    error is HubRejected -> "服务器拒绝请求或协议不兼容（HTTP ${error.status}）。"
    error is javax.net.ssl.SSLException -> "安全连接失败，请核对服务器地址与证书。"
    error is java.io.IOException -> "网络不可达或连接中断，已保留待发队列。"
    client?.state?.blocked == true -> "服务器身份或协议版本不兼容，已停止收发。"
    error is IllegalArgumentException || error is NoSuchElementException ->
        error.message?.takeIf { it.isNotBlank() } ?: "协议数据不兼容，请核对账号和服务器版本。"
    else -> "操作失败（${error.javaClass.simpleName}），请检查本机存储与授权状态。"
}

/**
 * User-facing copy for main-session authorization revocation failures (`RHEA-946` P2-4).
 * On network `IOException`, never falsely claim the message outbox was kept; state honestly
 * that revocation status could not be confirmed and ask the user to refresh and retry.
 */
internal fun describeMainSessionRevokeFailure(
    error: Exception,
    client: HubClient? = null
): String = when {
    error is CancellationException -> throw error
    error is java.io.IOException -> tr("未能确认是否已撤销，请刷新后重试。")
    else -> describeHubFailure(error, client)
}

/**
 * Strict whitelist user-facing copy for Bot pin/unpin failures.
 * Never leaks internal routes (`::`), account/device/conversation IDs, or raw exception/server messages.
 */
internal fun describeBotPinFailure(
    error: Exception,
    pinned: Boolean,
    client: HubClient? = null
): String = when {
    error is CancellationException -> throw error
    error is MustChangePassword ||
        error is Revoked ||
        error is Unauthorized ||
        error is HubAuthRejected ||
        error is ClockSkew -> describeHubFailure(error, client)
    error is HubRejected && error.errorCode?.trim()?.uppercase() == "ISOLATED_ACCOUNT_DENIED" ->
        tr("跨账号访问已拒绝：该 Bot 仅限所属账号本人使用。")
    error is HubRejected && error.errorCode?.trim()?.uppercase() in setOf(
        "COLLAB_PERMISSION_REVOKED",
        "BOT_REVOKED",
        "BOT_DISABLED"
    ) -> tr("未同步：该 Bot 已禁用或授权已撤销。")
    error is HubRejected && error.status == 403 ->
        tr("未同步：权限不足，请核对账号与写入权限。")
    error is HubRejected && error.status == 404 ->
        tr("未同步：未找到目标 Bot 或会话，请刷新列表后重试。")
    error is HubRejected ->
        if (pinned) tr("未同步：置顶未能生效，请稍后重试。")
        else tr("未同步：取消置顶未能生效，请稍后重试。")
    error is javax.net.ssl.SSLException ->
        tr("未同步：安全连接失败，请核对服务器地址与证书。")
    error is java.io.IOException ->
        tr("未同步：请检查连接后重试。")
    client?.state?.blocked == true ->
        tr("服务器身份或协议版本不兼容，已停止收发。")
    error is IllegalArgumentException && error.message in setOf(
        tr("请先登录服务器账号。"),
        tr("当前服务器账号已切换，请刷新列表后重试。")
    ) -> error.message!!
    else ->
        tr("未同步：请检查连接后重试。")
}

internal fun revocationBannerText(reason: RevocationReason?): String? = when (reason) {
    RevocationReason.USER_DISABLED -> describeHubAuthError(HubAuthErrorCode.USER_DISABLED).summary
    RevocationReason.FORCE_LOGOUT -> "管理员已强制重置登录会话，已清退当前账号本机数据，请重新登录。"
    RevocationReason.DEVICE_REVOKED -> describeHubAuthError(HubAuthErrorCode.DEVICE_REVOKED).summary
    null -> null
}

@Composable
internal fun OAuthProvidersSection(
    methods: HubAuthMethods,
    busy: Boolean,
    isInviteMode: Boolean,
    inviteToken: String,
    onStartOAuth: (OAuthProvider) -> Unit
) {
    val providers = methods.enabledOAuthProviders
    if (providers.isEmpty()) return
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(if (isInviteMode) "或使用受控邀请绑定外部账号" else "或使用服务器已开启的外部账号登录")
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            providers.forEach { provider ->
                val enabled = !busy && (!isInviteMode || inviteToken.isNotBlank())
                OutlinedButton(enabled = enabled, onClick = { onStartOAuth(provider) }) {
                    Text(
                        if (isInviteMode) "使用 ${provider.label} 激活"
                        else "使用 ${provider.label} 登录"
                    )
                }
            }
        }
    }
}

@Composable
internal fun HubUrlFirstAuthForm(
    busy: Boolean,
    discovery: HubDiscoveryResult?,
    onDiscover: (String) -> Unit,
    onLogin: (url: String, identifier: String, password: String, alias: String, attachments: Boolean) -> Unit,
    onRegisterInvite: (url: String, inviteToken: String, email: String, displayName: String, password: String, attachments: Boolean) -> Unit,
    onStartOAuth: (url: String, provider: OAuthProvider, inviteToken: String?, alias: String, attachments: Boolean) -> Unit,
    onSwitchLegacyManual: () -> Unit
) {
    var mode by remember { mutableStateOf(HubConnectMode.LOGIN) }
    var url by remember { mutableStateOf(discovery?.endpointUrl.orEmpty()) }
    var alias by remember { mutableStateOf("") }
    var identifier by remember { mutableStateOf("") }
    var email by remember { mutableStateOf("") }
    var inviteToken by remember { mutableStateOf("") }
    var displayName by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var requestImages by remember { mutableStateOf(false) }

    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            TextButton(enabled = !busy, onClick = { mode = HubConnectMode.LOGIN }) {
                Text(if (mode == HubConnectMode.LOGIN) "✓ 账号登录" else "账号登录")
            }
            TextButton(enabled = !busy, onClick = { mode = HubConnectMode.INVITE }) {
                Text(if (mode == HubConnectMode.INVITE) "✓ 邀请激活" else "邀请激活")
            }
            TextButton(enabled = !busy, onClick = onSwitchLegacyManual) {
                Text("手动/配对码")
            }
        }

        OutlinedTextField(
            value = url,
            onValueChange = { url = it },
            singleLine = true,
            enabled = !busy,
            label = { Text("服务器 HTTPS 地址") },
            modifier = Modifier.fillMaxWidth()
        )
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedButton(enabled = !busy && url.isNotBlank(), onClick = { onDiscover(url.trim()) }) {
                Text("探测服务器")
            }
            if (discovery != null) {
                val policyLabel = when (discovery.methods.registrationPolicy) {
                    "closed" -> "已关闭注册"
                    "invite_only" -> "仅管理员邀请"
                    else -> discovery.methods.registrationPolicy
                }
                Text("Hub ${discovery.hubId} · $policyLabel · ${discovery.latencyMs}ms")
            }
        }

        Row(verticalAlignment = Alignment.CenterVertically) {
            Checkbox(requestImages, { requestImages = it }, enabled = !busy)
            Text("允许按需读取附件（attachment:read）")
        }

        if (mode == HubConnectMode.LOGIN) {
            OutlinedTextField(
                value = identifier,
                onValueChange = { identifier = it },
                singleLine = true,
                enabled = !busy,
                label = { Text("邮箱或旧用户名") },
                modifier = Modifier.fillMaxWidth()
            )
            OutlinedTextField(
                value = password,
                onValueChange = { password = it },
                singleLine = true,
                enabled = !busy,
                visualTransformation = PasswordVisualTransformation(),
                label = { Text("密码") },
                modifier = Modifier.fillMaxWidth()
            )
            OutlinedTextField(
                value = alias,
                onValueChange = { alias = it },
                singleLine = true,
                enabled = !busy,
                label = { Text("账号别名（选填）") },
                modifier = Modifier.fillMaxWidth()
            )
            Button(
                enabled = !busy && url.isNotBlank() && identifier.isNotBlank() && password.isNotBlank(),
                onClick = {
                    val pwd = password
                    password = ""
                    onLogin(url.trim(), identifier.trim(), pwd, alias.trim(), requestImages)
                }
            ) { Text("登录服务器") }

            if (discovery != null && discovery.compatible) {
                OAuthProvidersSection(
                    methods = discovery.methods,
                    busy = busy,
                    isInviteMode = false,
                    inviteToken = "",
                    onStartOAuth = { provider ->
                        onStartOAuth(url.trim(), provider, null, alias.trim(), requestImages)
                    }
                )
            }
        } else {
            if (discovery?.methods?.registrationPolicy == "closed") {
                Text(describeHubAuthError(HubAuthErrorCode.INVITATION_REQUIRED).summary)
            }
            OutlinedTextField(
                value = inviteToken,
                onValueChange = { inviteToken = it },
                singleLine = true,
                enabled = !busy,
                label = { Text("管理员邀请码（hubinv_...）") },
                modifier = Modifier.fillMaxWidth()
            )
            OutlinedTextField(
                value = email,
                onValueChange = { email = it },
                singleLine = true,
                enabled = !busy,
                label = { Text("邮箱") },
                modifier = Modifier.fillMaxWidth()
            )
            OutlinedTextField(
                value = displayName,
                onValueChange = { displayName = it },
                singleLine = true,
                enabled = !busy,
                label = { Text("显示名称（选填）") },
                modifier = Modifier.fillMaxWidth()
            )
            OutlinedTextField(
                value = password,
                onValueChange = { password = it },
                singleLine = true,
                enabled = !busy,
                visualTransformation = PasswordVisualTransformation(),
                label = { Text("设置密码") },
                modifier = Modifier.fillMaxWidth()
            )
            Button(
                enabled = !busy && url.isNotBlank() && inviteToken.isNotBlank() &&
                    email.isNotBlank() && password.isNotBlank(),
                onClick = {
                    val pwd = password
                    password = ""
                    onRegisterInvite(
                        url.trim(),
                        inviteToken.trim(),
                        email.trim(),
                        displayName.trim(),
                        pwd,
                        requestImages
                    )
                }
            ) { Text("凭邀请码激活并登录") }

            if (discovery != null && discovery.compatible) {
                OAuthProvidersSection(
                    methods = discovery.methods,
                    busy = busy,
                    isInviteMode = true,
                    inviteToken = inviteToken.trim(),
                    onStartOAuth = { provider ->
                        onStartOAuth(url.trim(), provider, inviteToken.trim(), displayName.trim(), requestImages)
                    }
                )
            }
        }
    }
}

@Composable
internal fun HubForceChangePasswordCard(
    busy: Boolean,
    userIdentifier: String,
    onChangePassword: (currentPassword: String, newPassword: String) -> Unit,
    onLogout: () -> Unit
) {
    var currentPassword by remember { mutableStateOf("") }
    var newPassword by remember { mutableStateOf("") }
    var confirmPassword by remember { mutableStateOf("") }
    var localError by remember { mutableStateOf("") }

    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text("首次登录或重置后必须先修改密码")
        Text("账号：$userIdentifier。完成改密前已禁止访问会话列表与实时同步；改密成功后将自动用新密码刷新设备会话。")
        OutlinedTextField(
            value = currentPassword,
            onValueChange = { currentPassword = it; localError = "" },
            singleLine = true,
            enabled = !busy,
            visualTransformation = PasswordVisualTransformation(),
            label = { Text("当前临时密码") },
            modifier = Modifier.fillMaxWidth()
        )
        OutlinedTextField(
            value = newPassword,
            onValueChange = { newPassword = it; localError = "" },
            singleLine = true,
            enabled = !busy,
            visualTransformation = PasswordVisualTransformation(),
            label = { Text("新密码") },
            modifier = Modifier.fillMaxWidth()
        )
        OutlinedTextField(
            value = confirmPassword,
            onValueChange = { confirmPassword = it; localError = "" },
            singleLine = true,
            enabled = !busy,
            visualTransformation = PasswordVisualTransformation(),
            label = { Text("确认新密码") },
            modifier = Modifier.fillMaxWidth()
        )
        if (localError.isNotEmpty()) Text(localError)
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Button(
                enabled = !busy && currentPassword.isNotBlank() && newPassword.isNotBlank() && confirmPassword.isNotBlank(),
                onClick = {
                    when {
                        newPassword != confirmPassword -> localError = "两次输入的新密码不一致。"
                        newPassword == currentPassword -> localError = "新密码不能与当前临时密码相同。"
                        else -> {
                            val cur = currentPassword
                            val next = newPassword
                            currentPassword = ""
                            newPassword = ""
                            confirmPassword = ""
                            onChangePassword(cur, next)
                        }
                    }
                }
            ) { Text("修改密码并进入") }
            TextButton(enabled = !busy, onClick = onLogout) { Text("退出登录") }
        }
    }
}

@Composable
internal fun HubSelfPairingDialog(
    challenge: PairingChallengeResult,
    onDismiss: () -> Unit
) {
    val context = LocalContext.current
    var copied by remember { mutableStateOf(false) }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("一次性设备配对码") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text("仅限本人账号域使用，使用一次或超时后自动作废：")
                Text(challenge.pairingToken)
                if (challenge.allowedScopes.isNotEmpty()) {
                    Text("权限：${challenge.allowedScopes.joinToString(", ")}")
                }
                if (copied) Text("已复制到剪贴板")
            }
        },
        confirmButton = {
            TextButton(onClick = {
                val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                clipboard?.setPrimaryClip(ClipData.newPlainText("BotArk Pairing Token", challenge.pairingToken))
                copied = true
            }) { Text("复制配对码") }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text("关闭") }
        }
    )
}

@Composable
internal fun HubVoluntaryChangePasswordDialog(
    busy: Boolean,
    onDismiss: () -> Unit,
    onSubmit: (currentPassword: String, newPassword: String) -> Unit
) {
    var currentPassword by remember { mutableStateOf("") }
    var newPassword by remember { mutableStateOf("") }
    var confirmPassword by remember { mutableStateOf("") }
    var localError by remember { mutableStateOf("") }

    AlertDialog(
        onDismissRequest = { if (!busy) onDismiss() },
        title = { Text("修改账号密码") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text("修改密码后将撤销所有旧设备令牌，并自动以新密码刷新本机设备会话。")
                OutlinedTextField(
                    value = currentPassword,
                    onValueChange = { currentPassword = it; localError = "" },
                    singleLine = true,
                    enabled = !busy,
                    visualTransformation = PasswordVisualTransformation(),
                    label = { Text("当前密码") }
                )
                OutlinedTextField(
                    value = newPassword,
                    onValueChange = { newPassword = it; localError = "" },
                    singleLine = true,
                    enabled = !busy,
                    visualTransformation = PasswordVisualTransformation(),
                    label = { Text("新密码") }
                )
                OutlinedTextField(
                    value = confirmPassword,
                    onValueChange = { confirmPassword = it; localError = "" },
                    singleLine = true,
                    enabled = !busy,
                    visualTransformation = PasswordVisualTransformation(),
                    label = { Text("确认新密码") }
                )
                if (localError.isNotEmpty()) Text(localError)
            }
        },
        confirmButton = {
            TextButton(
                enabled = !busy && currentPassword.isNotBlank() && newPassword.isNotBlank() && confirmPassword.isNotBlank(),
                onClick = {
                    when {
                        newPassword != confirmPassword -> localError = "两次输入的新密码不一致。"
                        newPassword == currentPassword -> localError = "新密码不能与当前密码相同。"
                        else -> onSubmit(currentPassword, newPassword)
                    }
                }
            ) { Text("确认修改") }
        },
        dismissButton = {
            TextButton(enabled = !busy, onClick = onDismiss) { Text("取消") }
        }
    )
}
