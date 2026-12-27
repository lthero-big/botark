package com.qybaihe.botark.service

import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.*
import org.junit.Test

class UpdatePolicyTest {
    private val repo = "https://github.com/lthero-big/botark/releases/"
    private val pin = "a".repeat(64)
    private val hash = "b".repeat(64)
    private val apk = Artifact(repo + "download/v0.27.1/app.apk", 100, "com.qybaihe.botark",
        27001, "CN=Release", pin, hash)

    @Test fun exactIdentityAndContentRequired() {
        fun verify(value: Artifact = apk, installed: String = pin, debug: Boolean = false) =
            value.verify(apk.applicationId, 27001, hash, installed, pin, "CN=Release", debug)
        verify()
        assertThrows(IllegalArgumentException::class.java) { verify(installed = hash) }
        assertThrows(IllegalArgumentException::class.java) { verify(apk.copy(signingCertSha256 = hash)) }
        assertThrows(IllegalArgumentException::class.java) { verify(apk.copy(sha256 = pin)) }
        assertThrows(IllegalArgumentException::class.java) { verify(debug = true) }
        assertThrows(IllegalArgumentException::class.java) { verify(apk.copy(signingCertSubject = "CN=AndroidDebug")) }
    }

    @Test fun upgradeBoundsAndRedirects() {
        apk.requireUpgrade(27000)
        for (invalid in listOf(apk.copy(versionCode = 26999), apk.copy(versionCode = 27000),
            apk.copy(sizeBytes = 0), apk.copy(sizeBytes = 536870913),
            apk.copy(downloadUrl = repo + "download/../../../../other/botark/releases/download/file.apk"))) {
            assertThrows(IllegalArgumentException::class.java) { invalid.requireUpgrade(27000) }
        }
        assertFalse(allowedUpdateUrl(repo.replace("lthero-big", "other").toHttpUrl()))
        assertTrue(allowedUpdateUrl("https://release-assets.githubusercontent.com/file".toHttpUrl()))
    }

    @Test fun missingManifestIsQuietButServerFailureIsNotAnUpdate() {
        fun read(code: Int) = Response.Builder().request(Request.Builder().url(repo).build())
            .protocol(Protocol.HTTP_1_1).code(code).message("test").body("{}".toResponseBody())
            .build().use { it.manifestText() }
        assertNull(read(404))
        assertEquals("{}", read(200))
        assertThrows(IllegalStateException::class.java) { read(503) }
    }
}
