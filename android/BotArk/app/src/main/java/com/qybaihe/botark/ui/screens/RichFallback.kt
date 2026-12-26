package com.qybaihe.botark.ui.screens

import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.platform.LocalUriHandler
import com.qybaihe.botark.model.PlatformId

// Never execute an action or navigate to a URL supplied inside an unknown envelope.
internal fun officialPage(platform: PlatformId?, allowed: Boolean): String? =
    platform?.defaultHomeUrl?.takeIf { allowed && it.startsWith("https://") }

@Composable internal fun RichFallback(platform: PlatformId?) {
    val browser = LocalUriHandler.current
    val url = officialPage(platform, true)
    Card {
        Text("暂不支持此交互，请在原平台处理。不会代发操作。")
        if (url != null) {
            TextButton(onClick = { runCatching { browser.openUri(url) } }) {
                Text("打开 ${platform?.displayName} 官网")
            }
        } else Text("请在桌面端打开原会话")
    }
}
