package com.qybaihe.botark.ui.screens

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.platform.LocalContext
import com.qybaihe.botark.BuildConfig
import com.qybaihe.botark.service.*
import kotlinx.coroutines.*

@Composable internal fun UpdatePanel() {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var busy by remember { mutableStateOf(false) }
    var release by remember { mutableStateOf<Release?>(null) }
    var status by remember { mutableStateOf("") }
    suspend fun refresh(manual: Boolean) {
        busy = true
        try {
            release = withContext(Dispatchers.IO) { Updates.checkRelease(context, manual) }
            status = if (manual && release == null) "暂无可用的稳定版更新" else ""
        } catch (_: Exception) {
            release = null
            status = if (manual) "更新信息不可用，请稍后重试" else ""
        } finally { busy = false }
    }
    LaunchedEffect(Unit) { refresh(false) }
    Column {
        OutlinedButton(enabled = !busy, onClick = { scope.launch { refresh(true) } }) {
            Text("当前版本 ${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE}) · 检查更新")
        }
        if (status.isNotEmpty()) Text(status)
        release?.let { available ->
            Text("稳定版 ${available.version}\n${available.releaseNotes.take(3000)}")
            Button(enabled = !busy, onClick = {
                scope.launch {
                    busy = true
                    try {
                        val intent = withContext(Dispatchers.IO) {
                            Updates.installer(context, available) { status = "下载中 $it%" }
                        }
                        status = "校验通过，请在系统中确认安装"
                        context.startActivity(intent)
                    } catch (_: Exception) {
                        status = "下载、签名校验或系统安装失败。调试版禁止升级。"
                    } finally { busy = false }
                }
            }) { Text("下载并校验") }
            Row {
                TextButton(enabled = !busy, onClick = { Updates.dismiss(context, null); release = null }) { Text("明天提醒") }
                TextButton(enabled = !busy, onClick = { Updates.dismiss(context, available.version); release = null }) { Text("忽略此版本") }
            }
        }
    }
}
