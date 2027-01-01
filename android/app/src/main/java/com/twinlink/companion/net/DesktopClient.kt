package com.twinlink.companion.net

import com.twinlink.companion.protocol.PairedDesktop
import com.twinlink.companion.protocol.Protocol
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder

/** 手机 → 电脑的 HTTP 客户端（HttpURLConnection，零第三方依赖）。 */
class DesktopClient(private val host: String, private val port: Int, private val token: String) {
    data class Result(val status: Int, val body: String) { val ok get() = status in 200..299 }

    fun postJson(path: String, json: String): Result =
        request("POST", path, json.toByteArray(Charsets.UTF_8), "application/json; charset=utf-8")

    fun ping(): Result = request("GET", Protocol.PATH_PING, null, null)

    fun getJson(path: String): Result = request("GET", path, null, null)

    /**
     * 同步通道自愈校验：带 token 拉一次设置。
     * 200=配对有效同步可用；401/403=配对失效需重新扫码；连不上抛 IOException。
     */
    fun verifyToken(): Result = getJson(Protocol.PATH_SETTINGS)

    companion object {
        fun forDesktop(d: PairedDesktop) = DesktopClient(d.desktopHost, d.desktopPort, d.token)

        /**
         * 扫码配对（手机 → 电脑 POST /v1/pair，免 token、靠二维码里的一次性配对码）。
         * 须在后台线程调用；连不上抛 IOException，调用方转用户提示。
         */
        fun pairWithDesktop(host: String, port: Int, requestJson: String): Result =
            DesktopClient(host, port, "").postJson(Protocol.PATH_PAIR, requestJson)
    }

    /**
     * 发文件：必须先知道确切字节数（[size] > 0，调用方预检，0 字节不许发），
     * 用固定 Content-Length + 大小/校验和头，电脑端能验完整性；
     * 实际写出字节数与 [size] 对不上直接抛错，不让半截文件冒充送达。
     */
    fun sendFile(
        fileName: String, contentType: String?, size: Long, sha256: String?,
        writeBody: (OutputStream) -> Long,
    ): Result {
        require(size > 0) { "空文件不发送" }
        val conn = open(Protocol.PATH_FILES)
        conn.requestMethod = "POST"
        conn.setRequestProperty(Protocol.HEADER_FILENAME, URLEncoder.encode(fileName, "UTF-8"))
        conn.setRequestProperty(Protocol.HEADER_FILE_SIZE, size.toString())
        if (!sha256.isNullOrBlank())
            conn.setRequestProperty(Protocol.HEADER_FILE_SHA256, sha256)
        conn.setRequestProperty("Content-Type", contentType ?: "application/octet-stream")
        conn.doOutput = true
        conn.setFixedLengthStreamingMode(size)
        val written = conn.outputStream.use { writeBody(it) }
        if (written != size) {
            conn.disconnect()
            throw java.io.IOException("写出字节数 $written 与文件大小 $size 对不上")
        }
        return read(conn)
    }

    private fun request(method: String, path: String, body: ByteArray?, contentType: String?): Result {
        val conn = open(path)
        conn.requestMethod = method
        if (contentType != null) conn.setRequestProperty("Content-Type", contentType)
        if (body != null) {
            conn.doOutput = true
            conn.setFixedLengthStreamingMode(body.size)
            conn.outputStream.use { it.write(body) }
        }
        return read(conn)
    }

    private fun open(path: String): HttpURLConnection =
        (URL("http://$host:$port$path").openConnection() as HttpURLConnection).apply {
            connectTimeout = 5_000; readTimeout = 15_000
            if (token.isNotEmpty()) setRequestProperty("Authorization", "Bearer $token")
        }

    private fun read(conn: HttpURLConnection): Result {
        val status = conn.responseCode
        val stream = if (status in 200..299) conn.inputStream else conn.errorStream
        val body = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
        conn.disconnect()
        return Result(status, body)
    }
}

/** 本机局域网 IPv4（优先 Wi-Fi 私网地址），供配对二维码展示。 */
object LocalAddress {
    fun lanIpv4(): String? {
        val candidates = mutableListOf<String>()
        java.net.NetworkInterface.getNetworkInterfaces()?.toList()?.forEach { iface ->
            if (!iface.isUp || iface.isLoopback) return@forEach
            iface.inetAddresses.toList().forEach { addr ->
                val host = addr.hostAddress ?: return@forEach
                if (com.twinlink.companion.protocol.Lan.isPrivateOrLoopback(host) && !host.startsWith("127."))
                    candidates += host
            }
        }
        // 192.168.* 最常见，优先
        return candidates.firstOrNull { it.startsWith("192.168.") } ?: candidates.firstOrNull()
    }
}

/**
 * 批量发送：把同一内容发给给定桌面列表（调用方传当前电脑，见 CurrentTarget）。
 * 返回 (成功数, 总数)；单台失败不影响其他台。须在后台线程调用。
 */
object DesktopBroadcast {
    fun postJsonToAll(desktops: List<PairedDesktop>, path: String, json: String): Pair<Int, Int> {
        var okCount = 0
        for (d in desktops) {
            val ok = runCatching { DesktopClient.forDesktop(d).postJson(path, json).ok }
                .getOrDefault(false)
            if (ok) okCount++
        }
        return okCount to desktops.size
    }
}
