package com.qybaihe.botark.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.ArrowDownward
import androidx.compose.material.icons.rounded.ArrowUpward
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.DeleteOutline
import androidx.compose.material.icons.rounded.Edit
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.qybaihe.botark.model.PlatformId
import com.qybaihe.botark.model.SyncedGroup
import com.qybaihe.botark.service.BotGroupDeletionResult
import com.qybaihe.botark.service.BotPinResult
import com.qybaihe.botark.service.BotRoute
import com.qybaihe.botark.service.DirectDmStatus
import com.qybaihe.botark.service.HUB_BOT_NAME_MAX_BYTES
import com.qybaihe.botark.service.HUB_GROUP_NAME_MAX_BYTES
import com.qybaihe.botark.service.HubBot
import com.qybaihe.botark.service.HubConfigConflictException
import com.qybaihe.botark.service.HubRejected
import com.qybaihe.botark.service.HubState
import com.qybaihe.botark.service.MustChangePassword
import com.qybaihe.botark.service.Revoked
import com.qybaihe.botark.service.Unauthorized
import com.qybaihe.botark.service.canEditHubBot
import com.qybaihe.botark.service.canPinHubBot
import com.qybaihe.botark.service.canRevokeMainSessionAuth
import com.qybaihe.botark.service.computeUnifiedBotOverview
import com.qybaihe.botark.service.hubChats
import com.qybaihe.botark.service.shouldKeepWriteSheetOpen
import com.qybaihe.botark.tr
import com.qybaihe.botark.ui.components.PlatformBadgePill
import com.qybaihe.botark.ui.theme.ArkColors
import com.qybaihe.botark.ui.theme.ArkMonoFamily
import com.qybaihe.botark.ui.theme.ArkSansFamily
import com.qybaihe.botark.viewmodel.BotArkUiState
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

internal data class HubManagementActions(
    val onRenameBot: suspend (BotRoute, String, Long?) -> HubBot,
    val onMoveBotToGroup: suspend (BotRoute, String?, Long?) -> HubBot,
    val onCreateBotGroup: suspend (String, String) -> SyncedGroup,
    val onRenameBotGroup: suspend (String, String, Long?) -> SyncedGroup,
    val onDeleteBotGroup: suspend (String) -> BotGroupDeletionResult,
    val onReorderBotGroups: suspend (List<Pair<String, Int>>) -> List<SyncedGroup>,
    val onSetBotPinned: suspend (BotRoute, Boolean) -> BotPinResult,
    val onRevokeMainSessionAuth: (suspend (BotRoute) -> HubBot)? = null
)

internal fun describeBotCapabilityStatus(bot: HubBot): String = when (bot.directDmStatus()) {
    DirectDmStatus.READY -> if (bot.isLocalMainSessionBot() && bot.isMainSessionAuthorized()) {
        tr("已授权（主会话直聊）")
    } else {
        tr("在线 · 可直接私聊")
    }
    DirectDmStatus.OFFLINE_QUEUEABLE -> if (bot.isLocalMainSessionBot() && bot.isMainSessionAuthorized()) {
        tr("已授权（桌面节点离线 · 可加入离线队列）")
    } else {
        tr("桌面节点离线 · 可加入离线队列")
    }
    DirectDmStatus.MAIN_SESSION_AUTH_REQUIRED -> if (bot.isSharedVisibilityScope()) {
        tr("共享范围不支持主会话直聊")
    } else {
        tr("需在 Mac 端开启主会话直聊授权")
    }
    DirectDmStatus.MANUAL_BRIDGE -> tr("仅目录同步 · 请在本机桌面端或官方网页使用")
    DirectDmStatus.UNAVAILABLE -> tr("当前不可用")
}

internal fun describeMainSessionStatus(bot: HubBot, isOwn: Boolean): String = when {
    !isOwn -> tr("仅限所属账号本人")
    bot.isSharedVisibilityScope() -> tr("仅「仅本人」可见的 Bot 可开启")
    bot.isMainSessionAuthorized() -> if (bot.available) tr("已开启（原主会话）") else tr("已开启（节点离线）")
    else -> tr("未开启（需在 Mac 端开启主会话直聊授权）")
}

internal fun describeBotDeviceLabel(bot: HubBot): String =
    bot.nodeName?.trim()?.takeIf { it.isNotEmpty() }
        ?: if (bot.nodeId != null) tr("桌面执行节点") else tr("云端")

internal fun moveBotGroupFeedback(requestedGroupId: String?, savedGroupId: String?): String =
    if (savedGroupId == requestedGroupId) tr("已移动至分组")
    else tr("目标分组已不存在，已按服务器最新分组更新。")

/**
 * Unified deduplicated Bot overview card (aligned with Web/Mac PR #102 / #106).
 * Counts by real route deduplication without introducing a second Sync entry or showing internal routes.
 */
@Composable
internal fun UnifiedBotOverviewCard(
    hub: HubHomeState,
    state: BotArkUiState,
    modifier: Modifier = Modifier
) {
    val palette = ArkColors.current
    val overview = remember(hub.hub, state.snapshot.bots, state.snapshot.accounts) {
        computeUnifiedBotOverview(hub.hub, state.snapshot.bots) { bot -> state.status(bot).isLive }
    }
    val awaitingFirstHubSync = hub.hub != null && hub.hub.botList == null
    val cardShape = RoundedCornerShape(17.dp)

    Column(verticalArrangement = Arrangement.spacedBy(7.dp), modifier = modifier) {
        Text(
            text = tr("Bot 概览"),
            fontSize = 11.5.sp,
            fontWeight = FontWeight.SemiBold,
            color = palette.textSecondary,
            modifier = Modifier.padding(horizontal = 2.dp)
        )
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .shadow(5.dp, cardShape, ambientColor = Color.Black.copy(alpha = 0.05f))
                .clip(cardShape)
                .background(palette.surface)
                .border(0.8.dp, palette.hairline, cardShape)
                .padding(horizontal = 14.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            Row(
                horizontalArrangement = Arrangement.spacedBy(12.dp),
                modifier = Modifier.fillMaxWidth()
            ) {
                OverviewMetricColumn(
                    label = tr("全部 Bot"),
                    value = if (awaitingFirstHubSync) "—" else overview.totalBots.toString(),
                    modifier = Modifier.weight(1f)
                )
                OverviewMetricColumn(
                    label = tr("当前可用"),
                    value = if (awaitingFirstHubSync) "—" else "${overview.availableBots} / ${overview.totalBots}",
                    modifier = Modifier.weight(1f)
                )
                if (overview.hasHubLoaded) {
                    OverviewMetricColumn(
                        label = tr("分组"),
                        value = overview.groupCount.toString(),
                        modifier = Modifier.weight(1f)
                    )
                }
            }
            if (hub.stale) {
                Text(
                    text = tr("服务器暂不可达，显示上次同步数据。"),
                    fontSize = 11.sp,
                    color = palette.textSecondary
                )
            } else if (overview.hasHubLoaded && overview.localOnlyBots > 0) {
                Text(
                    text = tr("其中 ${overview.localOnlyBots} 个仅在本设备保存"),
                    fontSize = 11.sp,
                    color = palette.textSecondary
                )
            }
        }
    }
}

@Composable
private fun OverviewMetricColumn(label: String, value: String, modifier: Modifier = Modifier) {
    val palette = ArkColors.current
    Column(verticalArrangement = Arrangement.spacedBy(2.dp), modifier = modifier) {
        Text(
            text = label,
            fontSize = 11.sp,
            color = palette.textSecondary,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis
        )
        Text(
            text = value,
            fontSize = 17.sp,
            fontFamily = ArkMonoFamily,
            fontWeight = FontWeight.SemiBold,
            color = palette.textPrimary,
            maxLines = 1
        )
    }
}

/**
 * Native single-layer BottomSheet for Bot details, pin toggle, rename, and group assignment.
 * Strictly follows `unslop-ui`: no nested modals, no internal 4-tuple route strings.
 */
@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
internal fun HubBotDetailSheet(
    bot: HubBot,
    hubState: HubState,
    groups: List<SyncedGroup>,
    actions: HubManagementActions?,
    onDismiss: () -> Unit,
    onNotice: (String) -> Unit,
    onHubInvalidated: () -> Unit
) {
    val palette = ArkColors.current
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val scope = rememberCoroutineScope()
    val editable = canEditHubBot(hubState, bot) && actions != null
    val pinnable = canPinHubBot(hubState, bot) && actions != null
    val isPinned = hubChats(hubState)[bot.route.key]?.pinned == true
    val latestProfileKey by rememberUpdatedState(hubState.profile.key)
    val isOwn = bot.isOwnedBy(hubState.profile.accountId)
    val platform = PlatformId.entries.firstOrNull { it.wireId == bot.route.provider }
    val currentGroupName = groups.firstOrNull { it.id == bot.groupId }?.name ?: tr("未分组")

    var nameDraft by remember(bot.route.key) { mutableStateOf(bot.name) }
    var lastSyncedName by remember(bot.route.key) { mutableStateOf(bot.name) }
    var busy by remember { mutableStateOf(false) }
    var feedback by remember(bot.route.key) { mutableStateOf<String?>(null) }
    var renameConflict by remember(bot.route.key) { mutableStateOf(false) }
    var moveConflict by remember(bot.route.key) { mutableStateOf(false) }
    var confirmingMainSessionRevoke by remember(bot.route.key) { mutableStateOf(false) }
    val hasConflict = renameConflict || moveConflict
    val canRevokeMainSession = canRevokeMainSessionAuth(hubState, bot) && actions?.onRevokeMainSessionAuth != null

    // Keep draft synchronized with remote updates unless the user has unsaved edits.
    LaunchedEffect(bot.name) {
        if (nameDraft == lastSyncedName) {
            nameDraft = bot.name
        }
        lastSyncedName = bot.name
    }
    LaunchedEffect(bot.isMainSessionAuthorized()) {
        if (!bot.isMainSessionAuthorized()) confirmingMainSessionRevoke = false
    }

    val draftBytes = nameDraft.trim().toByteArray(Charsets.UTF_8).size
    val nameValid = nameDraft.trim().isNotEmpty() && draftBytes <= HUB_BOT_NAME_MAX_BYTES
    val nameChanged = nameDraft.trim() != bot.name.trim()

    ModalBottomSheet(
        onDismissRequest = { if (!busy) onDismiss() },
        sheetState = sheetState,
        containerColor = palette.surface
    ) {
        Column(
            verticalArrangement = Arrangement.spacedBy(12.dp),
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp)
                .padding(bottom = 28.dp)
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                modifier = Modifier.fillMaxWidth()
            ) {
                Text(
                    text = bot.name,
                    fontSize = 18.sp,
                    fontFamily = ArkSansFamily,
                    fontWeight = FontWeight.Bold,
                    color = palette.textPrimary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false)
                )
                if (platform != null) {
                    PlatformBadgePill(platform)
                }
            }

            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(14.dp))
                    .background(palette.canvas)
                    .border(0.8.dp, palette.hairline, RoundedCornerShape(14.dp))
            ) {
                DetailInfoRow(tr("平台"), platform?.displayName ?: bot.route.provider)
                HorizontalDivider(thickness = 0.6.dp, color = palette.hairline)
                DetailInfoRow(tr("分组"), currentGroupName)
                HorizontalDivider(thickness = 0.6.dp, color = palette.hairline)
                DetailInfoRow(tr("直聊状态"), describeBotCapabilityStatus(bot))
                if (bot.isLocalMainSessionBot()) {
                    HorizontalDivider(thickness = 0.6.dp, color = palette.hairline)
                    DetailInfoRow(tr("主会话跨端直聊"), describeMainSessionStatus(bot, isOwn))
                    HorizontalDivider(thickness = 0.6.dp, color = palette.hairline)
                    DetailInfoRow(tr("独立隔离会话"), tr("平台暂不支持（不用于群聊与自动协作）"))
                }
                HorizontalDivider(thickness = 0.6.dp, color = palette.hairline)
                DetailInfoRow(tr("所属设备"), describeBotDeviceLabel(bot))
                HorizontalDivider(thickness = 0.6.dp, color = palette.hairline)
                DetailInfoRow(
                    tr("归属"),
                    if (isOwn) tr("本账号") else tr("其他账号（只读）")
                )
            }

            // Android revoke-only security boundary (`RHEA-919` / `RHEA-945`):
            // NEVER offer an enable/grant toggle on mobile; only allow revoking an active grant.
            if (bot.isLocalMainSessionBot() && isOwn) {
                Column(
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(14.dp))
                        .background(palette.canvas)
                        .border(0.8.dp, palette.hairline, RoundedCornerShape(14.dp))
                        .padding(horizontal = 13.dp, vertical = 10.dp)
                ) {
                    if (canRevokeMainSession) {
                        if (!confirmingMainSessionRevoke) {
                            OutlinedButton(
                                enabled = !busy,
                                onClick = { confirmingMainSessionRevoke = true },
                                modifier = Modifier.fillMaxWidth()
                            ) {
                                Text(tr("撤销主会话直聊授权"), color = palette.rose)
                            }
                        } else {
                            Text(
                                text = tr("撤销后将停止跨端主会话直聊并中止在途任务，如需再次开启须回到 Mac 桌面端重新授权。"),
                                fontSize = 12.sp,
                                lineHeight = 17.sp,
                                color = palette.textSecondary
                            )
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                Button(
                                    enabled = !busy,
                                    onClick = {
                                        val requestProfileKey = hubState.profile.key
                                        busy = true
                                        feedback = null
                                        renameConflict = false
                                        moveConflict = false
                                        scope.launch {
                                            try {
                                                actions!!.onRevokeMainSessionAuth!!.invoke(bot.route)
                                                if (latestProfileKey == requestProfileKey) {
                                                    confirmingMainSessionRevoke = false
                                                    val okMsg = tr("已撤销主会话直聊授权")
                                                    feedback = okMsg
                                                    onNotice(okMsg)
                                                }
                                            } catch (e: CancellationException) {
                                                throw e
                                            } catch (e: Exception) {
                                                if (latestProfileKey == requestProfileKey) {
                                                    val msg = describeMainSessionRevokeFailure(e)
                                                    if (e is Revoked || e is MustChangePassword || e is Unauthorized) {
                                                        onHubInvalidated()
                                                        onDismiss()
                                                        onNotice(msg)
                                                    } else {
                                                        feedback = msg
                                                    }
                                                }
                                            } finally {
                                                busy = false
                                            }
                                        }
                                    }
                                ) {
                                    Text(tr("确认撤销"))
                                }
                                OutlinedButton(
                                    enabled = !busy,
                                    onClick = { confirmingMainSessionRevoke = false }
                                ) {
                                    Text(tr("取消"))
                                }
                            }
                        }
                    } else if (!bot.isMainSessionAuthorized()) {
                        Text(
                            text = if (bot.isSharedVisibilityScope()) {
                                tr("主会话跨端直聊仅限本人私有（仅本人）Bot，共享工作区不可开启。")
                            } else {
                                tr("需在 Mac 端开启主会话直聊授权，手机端仅支持查看状态与撤销授权。")
                            },
                            fontSize = 12.sp,
                            lineHeight = 17.sp,
                            color = palette.textSecondary
                        )
                    }
                }
            }

            if (busy) {
                LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
            }

            feedback?.let { msg ->
                Text(
                    text = msg,
                    fontSize = 12.sp,
                    lineHeight = 17.sp,
                    color = if (hasConflict) palette.amber else palette.textSecondary,
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(10.dp))
                        .background(
                            if (hasConflict) palette.amber.copy(alpha = 0.12f)
                            else palette.subtleFill
                        )
                        .padding(horizontal = 12.dp, vertical = 8.dp)
                )
            }

            if (pinnable) {
                OutlinedButton(
                    enabled = !busy,
                    onClick = {
                        val targetPinned = !isPinned
                        val requestProfileKey = hubState.profile.key
                        busy = true
                        feedback = null
                        renameConflict = false
                        moveConflict = false
                        scope.launch {
                            try {
                                val result = actions!!.onSetBotPinned(bot.route, targetPinned)
                                if (latestProfileKey == requestProfileKey) {
                                    val okMsg = if (result.pinned) tr("已置顶") else tr("已取消置顶")
                                    feedback = okMsg
                                    onNotice(okMsg)
                                }
                            } catch (e: CancellationException) {
                                throw e
                            } catch (e: Exception) {
                                if (latestProfileKey == requestProfileKey) {
                                    val msg = describeBotPinFailure(e, targetPinned)
                                    if (e is Revoked || e is MustChangePassword || e is Unauthorized) {
                                        onHubInvalidated()
                                        onDismiss()
                                        onNotice(msg)
                                    } else {
                                        feedback = msg
                                    }
                                }
                            } finally {
                                busy = false
                            }
                        }
                    },
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Text(if (isPinned) tr("取消置顶") else tr("置顶"))
                }
            }

            if (editable) {
                HorizontalDivider(thickness = 0.6.dp, color = palette.hairline)
                Text(
                    text = tr("修改名称"),
                    fontSize = 13.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = palette.textPrimary
                )
                OutlinedTextField(
                    value = nameDraft,
                    onValueChange = {
                        nameDraft = it
                        if (renameConflict) renameConflict = false
                    },
                    singleLine = true,
                    enabled = !busy,
                    label = { Text(tr("Bot 名称")) },
                    supportingText = {
                        Text(
                            text = "$draftBytes / $HUB_BOT_NAME_MAX_BYTES B",
                            fontFamily = ArkMonoFamily,
                            fontSize = 11.sp,
                            color = if (draftBytes > HUB_BOT_NAME_MAX_BYTES) palette.rose else palette.textTertiary
                        )
                    },
                    modifier = Modifier.fillMaxWidth()
                )
                Row(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Button(
                        enabled = !busy && nameValid && nameChanged,
                        onClick = {
                            val targetName = nameDraft.trim()
                            busy = true
                            feedback = null
                            renameConflict = false
                            moveConflict = false
                            scope.launch {
                                try {
                                    val saved = actions!!.onRenameBot(bot.route, targetName, bot.configVersion)
                                    nameDraft = saved.name
                                    lastSyncedName = saved.name
                                    val okMsg = tr("已更新 Bot 名称")
                                    feedback = okMsg
                                    onNotice(okMsg)
                                } catch (e: CancellationException) {
                                    throw e
                                } catch (e: HubConfigConflictException) {
                                    renameConflict = true
                                    feedback = describeHubFailure(e)
                                } catch (e: Exception) {
                                    if (e is Revoked || e is MustChangePassword) {
                                        onHubInvalidated()
                                        onDismiss()
                                        onNotice(describeHubFailure(e))
                                    } else {
                                        feedback = describeHubFailure(e)
                                    }
                                } finally {
                                    busy = false
                                }
                            }
                        }
                    ) {
                        Text(tr("保存名称"))
                    }
                    if (renameConflict) {
                        OutlinedButton(
                            enabled = !busy,
                            onClick = {
                                nameDraft = bot.name
                                lastSyncedName = bot.name
                                renameConflict = false
                                feedback = null
                            }
                        ) {
                            Text(tr("使用服务器名称"))
                        }
                    }
                }

                if (groups.isNotEmpty()) {
                    HorizontalDivider(thickness = 0.6.dp, color = palette.hairline)
                    Text(
                        text = tr("所属分组"),
                        fontSize = 13.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = palette.textPrimary
                    )
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        groups.forEach { group ->
                            val selected = bot.groupId == group.id
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(4.dp),
                                modifier = Modifier
                                    .clip(CircleShape)
                                    .background(if (selected) palette.ink else palette.canvas)
                                    .border(
                                        0.8.dp,
                                        if (selected) Color.Transparent else palette.hairline,
                                        CircleShape
                                    )
                                    .clickable(enabled = !busy && !selected) {
                                        busy = true
                                        feedback = null
                                        renameConflict = false
                                        moveConflict = false
                                        scope.launch {
                                            try {
                                                val updated = actions!!.onMoveBotToGroup(
                                                    bot.route,
                                                    group.id,
                                                    bot.configVersion
                                                )
                                                val msg = moveBotGroupFeedback(group.id, updated.groupId)
                                                feedback = msg
                                                onNotice(msg)
                                            } catch (e: CancellationException) {
                                                throw e
                                            } catch (e: HubConfigConflictException) {
                                                moveConflict = true
                                                feedback = describeHubFailure(e)
                                            } catch (e: Exception) {
                                                if (e is Revoked || e is MustChangePassword) {
                                                    onHubInvalidated()
                                                    onDismiss()
                                                    onNotice(describeHubFailure(e))
                                                } else {
                                                    feedback = describeHubFailure(e)
                                                }
                                            } finally {
                                                busy = false
                                            }
                                        }
                                    }
                                    .padding(horizontal = 12.dp, vertical = 7.dp)
                            ) {
                                if (selected) {
                                    Icon(
                                        imageVector = Icons.Rounded.Check,
                                        contentDescription = null,
                                        tint = palette.onInk,
                                        modifier = Modifier.size(13.dp)
                                    )
                                }
                                Text(
                                    text = group.name,
                                    fontSize = 12.5.sp,
                                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                                    color = if (selected) palette.onInk else palette.textPrimary,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                            }
                        }
                    }
                }
            } else {
                Text(
                    text = if (!isOwn) {
                        tr("该 Bot 属于其他账号，仅支持只读查看。")
                    } else {
                        tr("当前设备为只读权限，无法修改 Bot 名称或分组。")
                    },
                    fontSize = 12.sp,
                    color = palette.textSecondary
                )
            }
        }
    }
}

@Composable
private fun DetailInfoRow(label: String, value: String) {
    val palette = ArkColors.current
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 13.dp, vertical = 10.dp)
    ) {
        Text(
            text = label,
            fontSize = 12.5.sp,
            color = palette.textSecondary
        )
        Spacer(Modifier.weight(1f))
        Text(
            text = value,
            fontSize = 12.5.sp,
            fontWeight = FontWeight.Medium,
            color = palette.textPrimary,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis
        )
    }
}

/**
 * Native single-layer BottomSheet for Group CRUD & Reorder.
 * All create, inline rename, up/down reorder, and inline delete confirm live in one modal layer.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun HubGroupManageSheet(
    hubState: HubState,
    groups: List<SyncedGroup>,
    botCountsByGroupId: Map<String, Int>,
    actions: HubManagementActions,
    onDismiss: () -> Unit,
    onNotice: (String) -> Unit,
    onHubInvalidated: () -> Unit
) {
    val palette = ArkColors.current
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val scope = rememberCoroutineScope()
    val activeProfileKey = remember { hubState.profile.key }

    var newGroupName by remember { mutableStateOf("") }
    var pendingCreationKey by remember { mutableStateOf<String?>(null) }
    var editingGroupId by remember { mutableStateOf<String?>(null) }
    var editingNameDraft by remember { mutableStateOf("") }
    var deletingGroupId by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    var feedback by remember { mutableStateOf<String?>(null) }
    var isConflict by remember { mutableStateOf(false) }

    LaunchedEffect(
        hubState.profile.key,
        hubState.grant?.deviceId,
        hubState.mustChangePassword,
        hubState.blocked,
        hubState.grant?.syncWrite
    ) {
        if (!shouldKeepWriteSheetOpen(hubState, activeProfileKey)) {
            onDismiss()
        }
    }

    val newNameBytes = newGroupName.trim().toByteArray(Charsets.UTF_8).size
    val canCreate = !busy && newGroupName.trim().isNotEmpty() && newNameBytes <= HUB_GROUP_NAME_MAX_BYTES

    fun handleWriteError(e: Exception) {
        if (e is Revoked || e is MustChangePassword) {
            onHubInvalidated()
            onDismiss()
            onNotice(describeHubFailure(e))
            return
        }
        isConflict = e is HubConfigConflictException ||
            (e is HubRejected && e.status in setOf(409, 410))
        feedback = describeHubFailure(e)
    }

    ModalBottomSheet(
        onDismissRequest = { if (!busy) onDismiss() },
        sheetState = sheetState,
        containerColor = palette.surface
    ) {
        Column(
            verticalArrangement = Arrangement.spacedBy(12.dp),
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp)
                .padding(bottom = 28.dp)
        ) {
            Text(
                text = tr("分组管理"),
                fontSize = 18.sp,
                fontFamily = ArkSansFamily,
                fontWeight = FontWeight.Bold,
                color = palette.textPrimary
            )

            if (busy) {
                LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
            }

            feedback?.let { msg ->
                Text(
                    text = msg,
                    fontSize = 12.sp,
                    lineHeight = 17.sp,
                    color = if (isConflict) palette.amber else palette.textSecondary,
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(10.dp))
                        .background(
                            if (isConflict) palette.amber.copy(alpha = 0.12f)
                            else palette.subtleFill
                        )
                        .padding(horizontal = 12.dp, vertical = 8.dp)
                )
            }

            // Inline create group
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                modifier = Modifier.fillMaxWidth()
            ) {
                OutlinedTextField(
                    value = newGroupName,
                    onValueChange = {
                        if (it != newGroupName) pendingCreationKey = null
                        newGroupName = it
                    },
                    singleLine = true,
                    enabled = !busy,
                    label = { Text(tr("新建分组")) },
                    supportingText = {
                        Text(
                            text = "$newNameBytes / $HUB_GROUP_NAME_MAX_BYTES B",
                            fontFamily = ArkMonoFamily,
                            fontSize = 10.5.sp,
                            color = if (newNameBytes > HUB_GROUP_NAME_MAX_BYTES) palette.rose else palette.textTertiary
                        )
                    },
                    modifier = Modifier.weight(1f)
                )
                Button(
                    enabled = canCreate,
                    onClick = {
                        val targetName = newGroupName.trim()
                        val key = pendingCreationKey ?: UUID.randomUUID().toString().also { pendingCreationKey = it }
                        busy = true
                        feedback = null
                        isConflict = false
                        scope.launch {
                            try {
                                actions.onCreateBotGroup(targetName, key)
                                newGroupName = ""
                                pendingCreationKey = null
                                val okMsg = tr("已新建分组")
                                feedback = okMsg
                                onNotice(okMsg)
                            } catch (e: CancellationException) {
                                throw e
                            } catch (e: Exception) {
                                if (e is HubRejected && e.status == 410) {
                                    // Never recreate with a new key automatically after 410 tombstone.
                                    pendingCreationKey = null
                                }
                                handleWriteError(e)
                            } finally {
                                busy = false
                            }
                        }
                    }
                ) {
                    Text(tr("新建"))
                }
            }

            if (groups.isEmpty()) {
                Text(
                    text = tr("暂无服务器分组。"),
                    fontSize = 12.5.sp,
                    color = palette.textSecondary
                )
            } else {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(14.dp))
                        .background(palette.canvas)
                        .border(0.8.dp, palette.hairline, RoundedCornerShape(14.dp))
                ) {
                    groups.forEachIndexed { index, group ->
                        val isEditing = editingGroupId == group.id
                        val isDeleting = deletingGroupId == group.id
                        val count = botCountsByGroupId[group.id] ?: 0
                        val canDelete = groups.size > 1

                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 12.dp, vertical = 10.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            if (isEditing) {
                                val editBytes = editingNameDraft.trim().toByteArray(Charsets.UTF_8).size
                                OutlinedTextField(
                                    value = editingNameDraft,
                                    onValueChange = { editingNameDraft = it },
                                    singleLine = true,
                                    enabled = !busy,
                                    label = { Text(tr("分组名称")) },
                                    supportingText = {
                                        Text(
                                            text = "$editBytes / $HUB_GROUP_NAME_MAX_BYTES B",
                                            fontFamily = ArkMonoFamily,
                                            fontSize = 10.5.sp,
                                            color = if (editBytes > HUB_GROUP_NAME_MAX_BYTES) palette.rose else palette.textTertiary
                                        )
                                    },
                                    modifier = Modifier.fillMaxWidth()
                                )
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    Button(
                                        enabled = !busy && editingNameDraft.trim().isNotEmpty() &&
                                            editBytes <= HUB_GROUP_NAME_MAX_BYTES,
                                        onClick = {
                                            val targetName = editingNameDraft.trim()
                                            busy = true
                                            feedback = null
                                            isConflict = false
                                            scope.launch {
                                                try {
                                                    actions.onRenameBotGroup(group.id, targetName, group.configVersion)
                                                    editingGroupId = null
                                                    val okMsg = tr("已更新分组名称")
                                                    feedback = okMsg
                                                    onNotice(okMsg)
                                                } catch (e: CancellationException) {
                                                    throw e
                                                } catch (e: Exception) {
                                                    handleWriteError(e)
                                                } finally {
                                                    busy = false
                                                }
                                            }
                                        }
                                    ) {
                                        Text(tr("保存"))
                                    }
                                    TextButton(
                                        enabled = !busy,
                                        onClick = { editingGroupId = null }
                                    ) {
                                        Text(tr("取消"))
                                    }
                                }
                            } else {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    modifier = Modifier.fillMaxWidth()
                                ) {
                                    Column(modifier = Modifier.weight(1f)) {
                                        Text(
                                            text = group.name,
                                            fontSize = 14.sp,
                                            fontWeight = FontWeight.SemiBold,
                                            color = palette.textPrimary,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis
                                        )
                                        Text(
                                            text = tr("$count 个 Bot"),
                                            fontSize = 11.sp,
                                            color = palette.textSecondary
                                        )
                                    }
                                    IconButton(
                                        enabled = !busy && index > 0,
                                        onClick = {
                                            val nextOrder = groups.toMutableList().apply {
                                                val moved = removeAt(index)
                                                add(index - 1, moved)
                                            }.mapIndexed { i, g -> g.id to i }
                                            busy = true
                                            feedback = null
                                            isConflict = false
                                            scope.launch {
                                                try {
                                                    actions.onReorderBotGroups(nextOrder)
                                                    onNotice(tr("已更新分组顺序"))
                                                } catch (e: CancellationException) {
                                                    throw e
                                                } catch (e: Exception) {
                                                    handleWriteError(e)
                                                } finally {
                                                    busy = false
                                                }
                                            }
                                        }
                                    ) {
                                        Icon(
                                            imageVector = Icons.Rounded.ArrowUpward,
                                            contentDescription = tr("上移分组"),
                                            modifier = Modifier.size(18.dp)
                                        )
                                    }
                                    IconButton(
                                        enabled = !busy && index < groups.lastIndex,
                                        onClick = {
                                            val nextOrder = groups.toMutableList().apply {
                                                val moved = removeAt(index)
                                                add(index + 1, moved)
                                            }.mapIndexed { i, g -> g.id to i }
                                            busy = true
                                            feedback = null
                                            isConflict = false
                                            scope.launch {
                                                try {
                                                    actions.onReorderBotGroups(nextOrder)
                                                    onNotice(tr("已更新分组顺序"))
                                                } catch (e: CancellationException) {
                                                    throw e
                                                } catch (e: Exception) {
                                                    handleWriteError(e)
                                                } finally {
                                                    busy = false
                                                }
                                            }
                                        }
                                    ) {
                                        Icon(
                                            imageVector = Icons.Rounded.ArrowDownward,
                                            contentDescription = tr("下移分组"),
                                            modifier = Modifier.size(18.dp)
                                        )
                                    }
                                    IconButton(
                                        enabled = !busy,
                                        onClick = {
                                            deletingGroupId = null
                                            editingGroupId = group.id
                                            editingNameDraft = group.name
                                        }
                                    ) {
                                        Icon(
                                            imageVector = Icons.Rounded.Edit,
                                            contentDescription = tr("重命名分组"),
                                            modifier = Modifier.size(18.dp)
                                        )
                                    }
                                    IconButton(
                                        enabled = !busy && canDelete,
                                        onClick = {
                                            editingGroupId = null
                                            deletingGroupId = if (isDeleting) null else group.id
                                        }
                                    ) {
                                        Icon(
                                            imageVector = Icons.Rounded.DeleteOutline,
                                            contentDescription = tr("删除分组"),
                                            tint = if (canDelete) palette.rose else palette.textTertiary,
                                            modifier = Modifier.size(18.dp)
                                        )
                                    }
                                }
                            }

                            if (isDeleting) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    modifier = Modifier.fillMaxWidth()
                                ) {
                                    Text(
                                        text = tr("删除后组内 Bot 将移至首个保留分组"),
                                        fontSize = 11.5.sp,
                                        color = palette.textSecondary,
                                        modifier = Modifier.weight(1f)
                                    )
                                    TextButton(
                                        enabled = !busy,
                                        contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp),
                                        onClick = {
                                            busy = true
                                            feedback = null
                                            isConflict = false
                                            scope.launch {
                                                try {
                                                    actions.onDeleteBotGroup(group.id)
                                                    deletingGroupId = null
                                                    val okMsg = tr("已删除分组")
                                                    feedback = okMsg
                                                    onNotice(okMsg)
                                                } catch (e: CancellationException) {
                                                    throw e
                                                } catch (e: Exception) {
                                                    deletingGroupId = null
                                                    handleWriteError(e)
                                                } finally {
                                                    busy = false
                                                }
                                            }
                                        }
                                    ) {
                                        Text(tr("确认删除"), color = palette.rose)
                                    }
                                    IconButton(
                                        enabled = !busy,
                                        onClick = { deletingGroupId = null }
                                    ) {
                                        Icon(
                                            imageVector = Icons.Rounded.Close,
                                            contentDescription = tr("取消"),
                                            modifier = Modifier.size(16.dp)
                                        )
                                    }
                                }
                            }
                        }
                        if (index < groups.lastIndex) {
                            HorizontalDivider(thickness = 0.6.dp, color = palette.hairline)
                        }
                    }
                }
                if (groups.size == 1) {
                    Text(
                        text = tr("至少保留一个分组，无法删除最后一个分组。"),
                        fontSize = 11.5.sp,
                        color = palette.textSecondary
                    )
                }
            }
        }
    }
}
