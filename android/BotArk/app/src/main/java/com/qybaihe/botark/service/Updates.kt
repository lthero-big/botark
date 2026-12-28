package com.qybaihe.botark.service

import android.app.job.*
import android.content.*
import android.content.pm.*
import android.os.Build
import androidx.core.content.FileProvider
import com.qybaihe.botark.BuildConfig
import java.io.File
import java.security.MessageDigest
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import kotlinx.coroutines.*
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.Request
import okhttp3.Response

private const val REPO = "https://github.com/lthero-big/botark/releases/"
private const val INTERVAL = 6 * 3600000L

@Serializable internal data class Artifact(
    val downloadUrl: String, val sizeBytes: Long, val applicationId: String, val versionCode: Long,
    val signingCertSubject: String, val signingCertSha256: String, val sha256: String,
    val debuggable: Boolean = false
)
@Serializable internal data class Release(
    val schemaVersion: Int, val version: String, val channel: String, val draft: Boolean,
    val prerelease: Boolean, val releaseNotes: String, val android: Artifact
)

private fun ByteArray.hex() = joinToString("") { "%02x".format(it) }
internal fun Artifact.verify(packageName: String, code: Long, digest: String, installed: String,
    signer: String, subject: String, debug: Boolean) {
    require(packageName == "com.qybaihe.botark" && applicationId == packageName && code == versionCode)
    require(!debug && !debuggable && !listOf(signingCertSubject, subject).any {
        it.isBlank() || it.replace(Regex("\\s+"), "").contains("AndroidDebug", true)
    })
    require(digest.matches(Regex("[a-f0-9]{64}")) && digest == sha256)
    require(signer.matches(Regex("[a-f0-9]{64}")) && installed == signer &&
        signer == signingCertSha256.replace(":", "").lowercase())
}

internal fun Artifact.requireUpgrade(currentCode: Int) {
    require(sizeBytes in 1..536870912 && versionCode > currentCode)
    require(downloadUrl.startsWith(REPO + "download/") && allowedUpdateUrl(downloadUrl.toHttpUrl()))
}

internal fun allowedUpdateUrl(url: HttpUrl): Boolean =
    safeUrl(url) && url.port == 443 && when (url.host) {
        "github.com" -> url.toString().startsWith(REPO) &&
            !url.encodedPath.contains(Regex("%(2f|5c|25)", RegexOption.IGNORE_CASE))
        "release-assets.githubusercontent.com", "objects.githubusercontent.com" -> true
        else -> false
    }

internal fun Response.manifestText(): String? {
    if (code == 404) return null
    check(code == 200)
    val source = body!!.source()
    require(!source.request(262145))
    return source.readUtf8()
}

internal object Updates {
    private val http = secureClient().build()
    private val json = Json { ignoreUnknownKeys = true }
    private fun prefs(c: Context) = c.getSharedPreferences("release_policy", Context.MODE_PRIVATE)

    private fun fetch(path: String, manifest: Boolean = false): Response {
        require(path.startsWith(REPO))
        var url = path.toHttpUrl()
        repeat(5) {
            require(allowedUpdateUrl(url))
            val response = http.newCall(Request.Builder().url(url).build()).execute()
            if (response.code == 200 || (manifest && response.code == 404)) return response
            response.use {
                check(it.isRedirect)
                url = checkNotNull(url.resolve(it.header("Location")!!))
            }
        }
        error("Redirect limit")
    }

    @Synchronized fun checkRelease(c: Context, manual: Boolean): Release? {
        val prefs = prefs(c)
        val now = System.currentTimeMillis()
        val raw = if (!manual && now - prefs.getLong("last", 0) in 0 until INTERVAL) {
            prefs.getString("manifest", null) ?: return null
        } else {
            prefs.edit().putLong("last", now).remove("manifest").apply()
            fetch(REPO + "latest/download/mobile-release.json", manifest = true)
                .use { it.manifestText() } ?: return null
        }
        val release = json.decodeFromString<Release>(raw)
        require(release.schemaVersion == 1)
        if (release.channel != "stable" || release.draft || release.prerelease) return null
        if (versionNumber(release.version) <= versionNumber(BuildConfig.VERSION_NAME)) return null
        release.android.requireUpgrade(BuildConfig.VERSION_CODE)
        prefs.edit().putString("manifest", raw).apply()
        if (!manual && (prefs.getString("ignored", "") == release.version || prefs.getLong("later", 0) > now)) return null
        return release
    }

    fun dismiss(c: Context, version: String?) {
        val edit = prefs(c).edit()
        if (version == null) edit.putLong("later", System.currentTimeMillis() + 86400000)
        else edit.putString("ignored", version)
        edit.apply()
    }

    @Suppress("DEPRECATION")
    @Synchronized fun installer(c: Context, release: Release, progress: (Int) -> Unit): Intent {
        val apk = release.android
        apk.requireUpgrade(BuildConfig.VERSION_CODE)
        val dir = File(c.cacheDir, "updates").apply { mkdirs() }
        val file = File.createTempFile("verified-", ".apk", dir)
        try {
            val hash = MessageDigest.getInstance("SHA-256")
            fetch(apk.downloadUrl).use { response ->
                val input = response.body!!.byteStream()
                file.outputStream().use { out ->
                    val buffer = ByteArray(65536)
                    var size = 0L
                    while (true) {
                        val n = input.read(buffer)
                        if (n < 0) break
                        size += n
                        require(size <= apk.sizeBytes)
                        hash.update(buffer, 0, n)
                        out.write(buffer, 0, n)
                        progress((100 * size / apk.sizeBytes).toInt())
                    }
                    require(size == apk.sizeBytes)
                }
            }
            val digest = hash.digest().hex()
            require(digest == apk.sha256)
            val pm = c.packageManager
            val flags = if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES else PackageManager.GET_SIGNATURES
            val local = pm.getPackageInfo(c.packageName, flags)
            val remote = checkNotNull(pm.getPackageArchiveInfo(file.path, flags))
            fun cert(info: PackageInfo): ByteArray = (if (Build.VERSION.SDK_INT >= 28)
                info.signingInfo!!.apkContentsSigners else info.signatures!!).single().toByteArray()
            fun pin(info: PackageInfo) = MessageDigest.getInstance("SHA-256").digest(cert(info)).hex()
            val x509 = CertificateFactory.getInstance("X.509").generateCertificate(cert(remote).inputStream()) as X509Certificate
            require(remote.versionName == release.version)
            val code = if (Build.VERSION.SDK_INT >= 28) remote.longVersionCode else remote.versionCode.toLong()
            apk.verify(remote.packageName, code, digest, pin(local), pin(remote),
                x509.subjectX500Principal.name, BuildConfig.DEBUG ||
                    remote.applicationInfo!!.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0)
            val uri = FileProvider.getUriForFile(c, c.packageName + ".fileprovider", file)
            return Intent(Intent.ACTION_VIEW).setDataAndType(uri, "application/vnd.android.package-archive")
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        } catch (e: Exception) {
            file.delete()
            throw e
        }
    }

    fun schedule(c: Context) {
        c.getSystemService(JobScheduler::class.java).schedule(JobInfo.Builder(623, ComponentName(c, UpdateJob::class.java))
            .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY).setPeriodic(INTERVAL).build())
    }
}

class UpdateJob : JobService() {
    private var task: Job? = null
    override fun onStartJob(params: JobParameters): Boolean {
        task = CoroutineScope(Dispatchers.IO).launch {
            runCatching { Updates.checkRelease(applicationContext, false) }
            if (isActive) jobFinished(params, false)
        }
        return true
    }
    override fun onStopJob(params: JobParameters): Boolean {
        task?.cancel()
        return false
    }
}
