package com.qybaihe.botark.ui.screens

// Direct and room messages can carry a failed status without a diagnostic.
internal fun deliveryFailure(isUser: Boolean, delivery: String?, error: String?): String? =
    when {
        !error.isNullOrBlank() -> error
        isUser && delivery == "failed" -> "发送失败"
        else -> null
    }
