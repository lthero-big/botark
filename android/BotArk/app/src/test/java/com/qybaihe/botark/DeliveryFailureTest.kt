package com.qybaihe.botark

import com.qybaihe.botark.model.SyncedMessage
import com.qybaihe.botark.model.SyncedRoomMessage
import com.qybaihe.botark.ui.screens.deliveryFailure
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class DeliveryFailureTest {
    @Test fun directFailureWithoutDiagnostic() {
        val message = Json.decodeFromString<SyncedMessage>(
            """{"id":"m","botId":"b","role":"user","delivery":"failed"}"""
        )
        assertEquals("发送失败", deliveryFailure(message.isUser, message.delivery, message.error))
    }

    @Test fun roomFailureWithBlankDiagnostic() {
        val message = Json.decodeFromString<SyncedRoomMessage>(
            """{"id":"r","author":"User","delivery":"failed","error":"  "}"""
        )
        assertEquals("发送失败", deliveryFailure(message.isUser, message.delivery, message.error))
    }

    @Test fun preserveDiagnosticsAndIgnoreUnrelatedStates() {
        assertEquals("offline", deliveryFailure(true, "failed", "offline"))
        assertEquals("offline", deliveryFailure(false, null, "offline"))
        assertNull(deliveryFailure(false, "failed", null))
        for (status in listOf(null, "sending", "sent", "unknown")) {
            assertNull(deliveryFailure(true, status, ""))
        }
    }
}
