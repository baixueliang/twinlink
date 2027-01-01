package com.twinlink.companion.protocol

import org.json.JSONObject

/**
 * 找手机响铃（POST /v1/ring，需 token）：电脑让手机真响铃。
 * 纯逻辑：请求解析与时长钳制，可单测；实际播放见 service.RingController。
 *
 * 旧实现为什么没声（2026-12-31 排查）：电脑端只震动 + 调音量 +
 * `am start VIEW file:///system/media/audio/ringtones/`（打开铃声目录，
 * 没有任何播放器真正播放），手机伴侣也没有响铃接口。所以只有震动、没有铃声。
 * 修复：手机端用闹钟通道（STREAM_ALARM / USAGE_ALARM）循环播放系统闹钟铃声，
 * 静音/震动模式下闹钟通道仍出声；响铃期间临时把闹钟音量拉满，停后恢复。
 */
object Ring {
    const val ACTION_START = "start"
    const val ACTION_STOP = "stop"
    const val DEFAULT_SECONDS = 30
    const val MIN_SECONDS = 5
    const val MAX_SECONDS = 60

    data class Request(val action: String, val seconds: Int)

    /** 解析请求体；空体按 start+默认时长。action 非法抛异常（调用方回 400）。 */
    fun parseRequest(body: String): Request {
        if (body.isBlank()) return Request(ACTION_START, DEFAULT_SECONDS)
        val o = JSONObject(body)
        val action = o.optString("action", ACTION_START).trim().lowercase()
        require(action == ACTION_START || action == ACTION_STOP) { "bad ring action" }
        val seconds = if (o.has("seconds") && !o.isNull("seconds")) {
            val raw = o.get("seconds")
            require(raw is Number) { "seconds must be number" }
            raw.toInt()
        } else DEFAULT_SECONDS
        return Request(action, seconds.coerceIn(MIN_SECONDS, MAX_SECONDS))
    }

    fun responseJson(ringing: Boolean, seconds: Int): String = JSONObject().apply {
        put("ok", true); put("ringing", ringing); put("seconds", seconds)
    }.toString()
}
