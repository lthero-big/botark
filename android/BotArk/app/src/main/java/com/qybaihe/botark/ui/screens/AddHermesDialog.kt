package com.qybaihe.botark.ui.screens

import com.qybaihe.botark.tr
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.qybaihe.botark.ui.theme.ArkColors
import kotlinx.coroutines.launch

@Composable
fun AddHermesDialog(
    onAdd: suspend (name: String, baseUrl: String, apiKey: String?, model: String?) -> Unit,
    onDismiss: () -> Unit
) {
    val scope = rememberCoroutineScope()
    val palette = ArkColors.current
    var name by remember { mutableStateOf("Hermes") }
    var baseUrl by remember { mutableStateOf("http://127.0.0.1:8642") }
    var apiKey by remember { mutableStateOf("") }
    var model by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(tr("接入 Hermes"), fontSize = 16.sp, fontWeight = FontWeight.Bold) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedTextField(value = name, onValueChange = { name = it }, label = { Text(tr("名称"), fontSize = 12.sp) }, singleLine = true)
                OutlinedTextField(value = baseUrl, onValueChange = { baseUrl = it }, label = { Text("Base URL", fontSize = 12.sp) }, singleLine = true)
                OutlinedTextField(value = apiKey, onValueChange = { apiKey = it }, label = { Text(tr("API Key（可选）"), fontSize = 12.sp) }, singleLine = true)
                OutlinedTextField(value = model, onValueChange = { model = it }, label = { Text(tr("模型（留空自动探测）"), fontSize = 12.sp) }, singleLine = true)
                if (error != null) {
                    Text(error!!, fontSize = 12.sp, color = palette.rose)
                }
            }
        },
        confirmButton = {
            TextButton(
                enabled = !busy && baseUrl.trim().isNotEmpty(),
                onClick = {
                    scope.launch {
                        busy = true
                        error = null
                        runCatching {
                            onAdd(name, baseUrl, apiKey.ifBlank { null }, model.ifBlank { null })
                        }.onSuccess {
                            busy = false
                            onDismiss()
                        }.onFailure {
                            busy = false
                            error = it.message ?: tr("连接失败")
                        }
                    }
                }
            ) { Text(if (busy) tr("连接中...") else tr("添加")) }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text(tr("取消")) }
        }
    )
}
