package com.qybaihe.botark.service

import com.qybaihe.botark.BuildConfig
import okhttp3.*
import java.io.IOException

internal val tls13 = ConnectionSpec.Builder(ConnectionSpec.MODERN_TLS)
    .tlsVersions(TlsVersion.TLS_1_3).build()

internal fun privateLan(host: String): Boolean {
    val octets = host.split('.')
    if (octets.size != 4 || octets.any { it.toIntOrNull()?.let { n -> n in 0..255 && n.toString() == it } != true }) return false
    return octets[0] == "10" || host.startsWith("192.168.") ||
        (octets[0] == "172" && octets[1].toInt() in 16..31)
}

internal fun bridgeScheme(host: String): String {
    require(host.matches(Regex("[a-zA-Z0-9._:-]+")))
    return if (host == "127.0.0.1" || (BuildConfig.LEGACY_LAN && privateLan(host))) "http" else "https"
}

internal fun safeUrl(url: HttpUrl, bridge: Boolean = false): Boolean =
    (url.isHttps || (bridge && bridgeScheme(url.host) == "http")) &&
        url.username.isEmpty() && url.password.isEmpty() && url.fragment == null &&
        url.queryParameterNames.none { it.contains("token", ignoreCase = true) || it.contains("ticket", ignoreCase = true) }

internal fun secureClient(bridge: Boolean = false, loopback: Boolean = false) = OkHttpClient.Builder()
    .connectionSpecs(if (bridge || loopback) listOf(tls13, ConnectionSpec.CLEARTEXT) else listOf(tls13))
    .followRedirects(false).followSslRedirects(false)
    .addInterceptor { chain ->
        if (!safeUrl(chain.request().url, bridge || (loopback && chain.request().url.host == "127.0.0.1"))) throw IOException("Unsafe endpoint")
        chain.proceed(chain.request())
    }
