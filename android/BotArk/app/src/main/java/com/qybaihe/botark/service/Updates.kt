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

internal object Updates {
    private val http = secureClient().build()
    private val json = Json { ignoreUnknownKeys = true }
    private fun prefs(c: Context) = c.getSharedPreferences("release_policy", Context.MODE_PRIVATE)

    private fun fetch(path: String): Response {
        require(path.startsWith(REPO))
        var url = path.toHttpUrl()
        repeat(5) {
            require(safeUrl(url) && url.port == 443 && url.host in setOf("github.com",
                "release-assets.githubusercontent.com", "objects.githubusercontent.com"))
            val response = http.newCall(Request.Builder().url(url).build()).execute()
            if (response.code == 200) return response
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
            prefs.edit().putLong("last", now).apply()
            fetch(REPO + "latest/download/mobile-release.json").use {
                val source = it.body!!.source()
                require(!source.request(262145))
                source.readUtf8()
            }
        }
        val release = json.decodeFromString<Release>(raw)
        require(release.schemaVersion == 1 && release.channel == "stable" && !release.draft && !release.prerelease)
        prefs.edit().putString("manifest", raw).apply()
        if (versionNumber(release.version) <= versionNumber(BuildConfig.VERSION_NAME)) return null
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
        require(apk.sizeBytes in 1..536870912 && apk.versionCode > BuildConfig.VERSION_CODE)
        require(apk.downloadUrl.startsWith(REPO + "download/"))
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
            apk.verify(remote.packageName, remote.versionCode.toLong(), digest, pin(local), pin(remote),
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
