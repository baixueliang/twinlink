package com.twinlink.companion.protocol

import org.json.JSONObject

/**
 * TwinLink 局域网协议 v1 —— 与 docs/protocol.md 一一对应，改协议先改文档。
 * 纯逻辑层：不依赖 Android API，可在 JVM 上单测。
 */
object Protocol {
    const val VERSION = 1
    const val APP_ID = "twinlink"
    /** 电脑端接收服务端口（手机 → 电脑：通知/剪贴板/文件） */
    const val DESKTOP_PORT = 49321
    /** 手机端服务端口（电脑 → 手机：配对/剪贴板/文件） */
    const val PHONE_PORT = 49322

    const val PATH_PAIR = "/v1/pair"
    const val PATH_PING = "/v1/ping"
    const val PATH_NOTIFICATIONS = "/v1/notifications"
    const val PATH_CLIPBOARD = "/v1/clipboard"
    const val PATH_FILES = "/v1/files"
    const val PATH_UNPAIR = "/v1/unpair"
    const val PATH_SETTINGS = "/v1/settings"
    const val PATH_CONNECT_REQUEST = "/v1/connect-request"
    const val PATH_RING = "/v1/ring"  // 电脑→手机找手机响铃（需 token，见 protocol/Ring.kt）

    /** mDNS 服务类型：手机广播 _twinlink._tcp，TXT 带 name 与 port=49322。 */
    const val MDNS_SERVICE_TYPE = "_twinlink._tcp."

    const val HEADER_FILENAME = "X-TwinLink-Filename" // 值 = URL 编码的 UTF-8 文件名
    const val HEADER_FILE_SIZE = "X-TwinLink-Size"    // 文件字节数（完整性校验，见 FileIntegrity）
    const val HEADER_FILE_SHA256 = "X-TwinLink-Sha256" // 文件内容 SHA-256 十六进制小写
    const val MAX_JSON_BYTES = 256 * 1024
    const val MAX_CLIPBOARD_CHARS = 100_000
    const val MAX_FILE_BYTES = 200L * 1024 * 1024

    /** 错误码（HTTP 状态见 docs/protocol.md 错误表） */
    object Err {
        const val BAD_REQUEST = "bad_request"
        const val UNAUTHORIZED = "unauthorized"
        const val PAIRING_INVALID = "pairing_invalid"
        const val PAIRING_EXPIRED = "pairing_expired"
        const val TOO_MANY_ATTEMPTS = "too_many_attempts"
        const val FORBIDDEN_NON_LAN = "forbidden_non_lan"
        const val NOT_FOUND = "not_found"
        const val TOO_LARGE = "too_large"
        const val INTERNAL = "internal"
        const val REJECTED = "rejected"               // connect-request 被用户拒绝（403）
        const val CONNECT_PENDING = "connect_pending" // 已有待确认连接请求（409 防刷）
        const val CONNECT_TIMEOUT = "connect_timeout" // connect-request 60 秒无人确认（408）
        const val PAIRING_FULL = "pairing_full"       // 已配对桌面达上限 4 台（409）
        const val EMPTY_FILE = "empty_file"           // 文件 0 字节，拒绝保存（400）
        const val INCOMPLETE_FILE = "incomplete_file" // 字节数/校验和对不上，拒绝保存（400）
    }

    fun errorJson(code: String, message: String): String =
        JSONObject().put("error", JSONObject().put("code", code).put("message", message)).toString()

    fun parseErrorCode(body: String): String? = try {
        JSONObject(body).optJSONObject("error")?.optString("code")?.ifEmpty { null }
    } catch (e: Exception) { null }
}

/** 一条要同步到电脑的通知。 */
data class NotificationPayload(
    val id: String,
    val appName: String,
    val packageName: String,
    val title: String,
    val text: String,
    val postedAt: Long, // epoch 毫秒
    val isVerificationCode: Boolean,
    val verificationCode: String?,
) {
    fun toJson(): String = JSONObject().apply {
        put("id", id); put("appName", appName); put("packageName", packageName)
        put("title", title); put("text", text); put("postedAt", postedAt)
        put("isVerificationCode", isVerificationCode)
        if (verificationCode != null) put("verificationCode", verificationCode)
    }.toString()

    companion object {
        fun fromJson(s: String): NotificationPayload {
            val o = JSONObject(s)
            // 显式 JSON null 与缺字段等价，不能让 getString 在 null 上抛错
            val code = if (o.has("verificationCode") && !o.isNull("verificationCode"))
                o.optString("verificationCode").ifEmpty { null } else null
            val postedAt = o.getLong("postedAt")
            require(postedAt >= 0) { "bad postedAt" }
            return NotificationPayload(
                id = o.getString("id"), appName = o.getString("appName"),
                packageName = o.getString("packageName"),
                title = o.optString("title"), text = o.optString("text"),
                postedAt = postedAt,
                // 标志与验证码本体保持一致：有码才标 true
                isVerificationCode = code != null,
                verificationCode = code,
            )
        }
    }
}

data class ClipboardPayload(val text: String, val sentAt: Long) {
    fun toJson(): String = JSONObject().put("text", text).put("sentAt", sentAt).toString()
    companion object {
        fun fromJson(s: String): ClipboardPayload {
            val o = JSONObject(s)
            val text = o.getString("text")
            require(text.length <= Protocol.MAX_CLIPBOARD_CHARS) { "clipboard too large" }
            val sentAt = o.optLong("sentAt")
            require(sentAt >= 0) { "bad sentAt" }
            return ClipboardPayload(text, sentAt)
        }
    }
}

/** 配对二维码内容：电脑端扫码或粘贴此 JSON 即可发起配对。 */
data class PairingQr(val phoneName: String, val host: String, val port: Int, val code: String) {
    fun toJson(): String = JSONObject().apply {
        put("app", Protocol.APP_ID); put("v", Protocol.VERSION)
        put("name", phoneName); put("host", host); put("port", port); put("code", code)
    }.toString()
    companion object {
        fun fromJson(s: String): PairingQr {
            val o = JSONObject(s)
            require(o.optString("app") == Protocol.APP_ID) { "not a TwinLink QR" }
            require(o.optInt("v") == Protocol.VERSION) { "unsupported protocol version" }
            val host = o.getString("host"); val port = o.getInt("port"); val code = o.getString("code")
            require(Lan.isPrivateOrLoopback(host)) { "QR host must be a LAN address" }
            require(port in 1..65535) { "bad port" }
            require(code.matches(Regex("""\d{6}"""))) { "bad pairing code" }
            return PairingQr(o.getString("name"), host, port, code)
        }
    }
}

data class PairRequest(val code: String, val desktopName: String, val desktopHost: String, val desktopPort: Int) {
    fun toJson(): String = JSONObject().apply {
        put("code", code); put("desktopName", desktopName)
        put("desktopHost", desktopHost); put("desktopPort", desktopPort)
    }.toString()
    companion object {
        fun fromJson(s: String): PairRequest {
            val o = JSONObject(s)
            val port = o.getInt("desktopPort")
            require(port in 1..65535) { "bad desktopPort" }
            require(o.getString("desktopHost").isNotBlank()) { "bad desktopHost" }
            // 配对码只接受 6 位数字（允许中间一个空格，如界面展示的 "123 456"）
            require(o.getString("code").trim().matches(Regex("""\d{6}|\d{3} \d{3}"""))) { "bad pairing code" }
            return PairRequest(o.getString("code"), o.optString("desktopName", "电脑"),
                o.getString("desktopHost"), port)
        }
    }
}

data class PairResponse(
    val token: String,
    val phoneName: String,
    val phonePort: Int,
    /** 本机稳定身份（Settings.deviceId）；电脑靠它认同机重配，旧版电脑忽略此字段 */
    val deviceId: String = "",
) {
    fun toJson(): String = JSONObject().apply {
        put("token", token); put("phoneName", phoneName); put("phonePort", phonePort)
        if (deviceId.isNotBlank()) put("deviceId", deviceId)
    }.toString()
    companion object {
        fun fromJson(s: String): PairResponse {
            val o = JSONObject(s)
            val token = o.getString("token"); val port = o.getInt("phonePort")
            require(PairingSession.isValidTokenFormat(token)) { "bad token format" }
            require(port in 1..65535) { "bad phonePort" }
            require(o.getString("phoneName").isNotBlank()) { "bad phoneName" }
            return PairResponse(token, o.getString("phoneName"), port, o.optString("deviceId"))
        }
    }
}

fun pingJson(name: String, role: String, nowMs: Long): String = JSONObject().apply {
    put("app", Protocol.APP_ID); put("v", Protocol.VERSION)
    put("name", name); put("role", role); put("time", nowMs)
}.toString()
