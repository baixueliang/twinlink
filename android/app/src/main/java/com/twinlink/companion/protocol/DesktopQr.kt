package com.twinlink.companion.protocol

import org.json.JSONObject

/**
 * 电脑端配对二维码（第二批主配对路径，见 docs/protocol.md「扫码配对」）：
 * 电脑显示二维码，内容 JSON
 * `{"app":"twinlink","v":1,"role":"desktop","name":"<电脑名>","host":"<电脑局域网IP>","port":49321,"code":"123456"}`
 * code 6 位、5 分钟、一次性。手机扫码校验后 POST 电脑 /v1/pair 完成配对。
 * 纯逻辑，可单测；解析失败给出具体原因，界面据此提示（不把内部错误抛给用户）。
 */
data class DesktopQr(val name: String, val host: String, val port: Int, val code: String) {

    enum class Reject(val userMessage: String) {
        NOT_JSON("这不是 TwinLink 配对二维码（内容不是 JSON）"),
        NOT_TWINLINK("这不是 TwinLink 的二维码"),
        BAD_VERSION("二维码协议版本不支持，请升级 TwinLink"),
        NOT_DESKTOP("这是手机端的二维码，请扫描电脑屏幕上显示的配对二维码"),
        BAD_NAME("二维码里没有电脑名称，请让电脑刷新二维码"),
        BAD_HOST("二维码里的电脑地址不是局域网地址，请确认电脑连着同一 Wi-Fi 后刷新二维码"),
        BAD_PORT("二维码里的端口不合法，请让电脑刷新二维码"),
        BAD_CODE("二维码里的配对码不合法，请让电脑刷新二维码"),
    }

    sealed interface ParseResult {
        data class Ok(val qr: DesktopQr) : ParseResult
        data class Err(val reject: Reject) : ParseResult
    }

    companion object {
        fun parse(text: String): ParseResult {
            val o = try { JSONObject(text.trim()) } catch (e: Exception) {
                return ParseResult.Err(Reject.NOT_JSON)
            }
            if (o.optString("app") != Protocol.APP_ID) return ParseResult.Err(Reject.NOT_TWINLINK)
            // v 必须是数字 1（字符串 "1" 视为版本不符，避免宽松解析掩盖对端 bug）
            val v = o.opt("v")
            if (v !is Number || v.toInt() != Protocol.VERSION || v.toDouble() != Protocol.VERSION.toDouble())
                return ParseResult.Err(Reject.BAD_VERSION)
            // role 必须显式为 desktop：旧版手机二维码没有 role 字段，扫到要明确提示扫错了端
            if (o.optString("role") != "desktop") return ParseResult.Err(Reject.NOT_DESKTOP)
            val name = o.optString("name").trim().take(64)
            if (name.isEmpty()) return ParseResult.Err(Reject.BAD_NAME)
            val host = o.optString("host").trim()
            if (!Lan.isPrivateOrLoopback(host)) return ParseResult.Err(Reject.BAD_HOST)
            val portRaw = o.opt("port")
            val port = (portRaw as? Number)?.toInt() ?: -1
            if (portRaw !is Number || port !in 1..65535 || (portRaw as Number).toDouble() != port.toDouble())
                return ParseResult.Err(Reject.BAD_PORT)
            val code = o.optString("code").trim()
            if (!code.matches(Regex("""\d{6}"""))) return ParseResult.Err(Reject.BAD_CODE)
            return ParseResult.Ok(DesktopQr(name, host, port, code))
        }
    }
}

/** 手机扫码后发给电脑的配对请求：POST http://<host>:<port>/v1/pair。 */
data class DesktopPairRequest(
    val code: String,
    val phoneName: String,
    val phoneHost: String,
    val phonePort: Int = Protocol.PHONE_PORT,
    /** 本机稳定身份（Settings.deviceId）；空串=旧版不带，电脑退回按 host 认同机 */
    val deviceId: String = "",
) {
    fun toJson(): String = JSONObject().apply {
        put("code", code); put("phoneName", phoneName)
        put("phoneHost", phoneHost); put("phonePort", phonePort)
        if (deviceId.isNotBlank()) put("deviceId", deviceId)
    }.toString()
}

/** 电脑配对成功响应：200 {"token":"<64hex>","desktopName":"<电脑名>"}。 */
data class DesktopPairResponse(val token: String, val desktopName: String) {
    companion object {
        /** 解析并校验；token 格式不对抛 IllegalArgumentException，调用方按配对失败提示。 */
        fun fromJson(s: String, fallbackName: String): DesktopPairResponse {
            val o = JSONObject(s)
            val token = o.optString("token")
            require(PairingSession.isValidTokenFormat(token)) { "bad token format" }
            val name = o.optString("desktopName").trim().take(64).ifEmpty { fallbackName }
            return DesktopPairResponse(token, name)
        }
    }
}

/**
 * 扫码配对失败时给用户看的话：优先按 error.code（401/403 带 error.code），
 * 没有可识别 code 时按 HTTP 状态兜底。纯逻辑，可单测。
 */
fun pairErrorMessage(httpStatus: Int, errorCode: String?): String = when (errorCode) {
    Protocol.Err.PAIRING_INVALID -> "配对码不正确或已被用过，请让电脑刷新二维码后重新扫"
    Protocol.Err.PAIRING_EXPIRED -> "二维码已过期（5 分钟），请让电脑刷新二维码后重新扫"
    Protocol.Err.TOO_MANY_ATTEMPTS -> "配对尝试次数过多，请让电脑刷新二维码后重新扫"
    Protocol.Err.PAIRING_FULL -> "已配对的电脑达到上限（4 台），请先在「已配对的电脑」里断开一台再扫"
    Protocol.Err.FORBIDDEN_NON_LAN -> "电脑拒绝了连接：手机与电脑不在同一局域网，请连同一 Wi-Fi 后重试"
    Protocol.Err.UNAUTHORIZED -> "电脑拒绝了配对（未授权），请让电脑刷新二维码后重新扫"
    Protocol.Err.BAD_REQUEST -> "配对请求被电脑拒绝（格式错误），请升级两端 TwinLink 后重试"
    else -> when (httpStatus) {
        401, 403 -> "配对被电脑拒绝（$httpStatus），请让电脑刷新二维码后重新扫"
        404 -> "连上了电脑，但对方不是 TwinLink 服务（404），请确认电脑端 TwinLink 正在运行"
        in 500..599 -> "电脑端内部错误（$httpStatus），请稍后重试"
        else -> "配对失败（HTTP $httpStatus），请确认同一 Wi-Fi 后重试"
    }
}

/**
 * 快捷发送「发链接」输入规范化：已带 http(s):// 原样；像域名/局域网地址的补 https://；
 * 空白、含空格、明显不是链接的返回 null（界面提示）。纯逻辑，可单测。
 */
fun normalizeLink(raw: String): String? {
    val s = raw.trim()
    if (s.isEmpty() || s.length > 2048 || s.any { it.isWhitespace() }) return null
    val lower = s.lowercase()
    if (lower.startsWith("http://") || lower.startsWith("https://")) {
        val rest = s.substringAfter("://")
        return if (rest.isNotEmpty() && rest.contains('.') || rest.startsWith("localhost")) s else null
    }
    if (s.contains("://")) return null // 其他 scheme 不转发，避免把任意协议链接推给电脑
    // 域名或 IP 形态：含点、点两侧非空、只含链接常见字符
    if (!s.contains('.')) return null
    if (!s.all { it.isLetterOrDigit() || it in "-._~:/?#[]@!$&'()*+,;=%" }) return null
    val hostPart = s.substringBefore('/').substringBefore('?').substringBefore('#')
    if (hostPart.startsWith(".") || hostPart.endsWith(".") || hostPart.contains("..")) return null
    return "https://$s"
}
