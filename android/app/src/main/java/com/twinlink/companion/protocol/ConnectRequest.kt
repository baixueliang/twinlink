package com.twinlink.companion.protocol

import org.json.JSONObject

/**
 * 自动发现后的连接请求（见 docs/protocol.md「自动发现与连接请求」）：
 * 电脑经 mDNS 发现手机后 POST /v1/connect-request（免 token、仅局域网），
 * 手机弹窗请用户确认，允许才发 token。60 秒无响应超时。
 */
data class ConnectRequest(val desktopName: String, val desktopHost: String, val desktopPort: Int) {
    fun toJson(): String = JSONObject().apply {
        put("desktopName", desktopName); put("desktopHost", desktopHost); put("desktopPort", desktopPort)
    }.toString()

    companion object {
        fun fromJson(s: String): ConnectRequest {
            val o = JSONObject(s)
            val host = o.getString("desktopHost")
            val port = o.optInt("desktopPort", Protocol.DESKTOP_PORT)
            require(Lan.isPrivateOrLoopback(host)) { "desktopHost must be a LAN address" }
            require(port in 1..65535) { "bad desktopPort" }
            val name = o.optString("desktopName", "电脑").trim().ifEmpty { "电脑" }.take(64)
            return ConnectRequest(name, host, port)
        }
    }
}

/**
 * 连接确认门：同一时刻只允许一个待确认请求（防刷）。
 * 已有待确认时新请求直接 Busy（HTTP 409）；用户允许/拒绝或 60 秒超时后释放。
 * 纯逻辑 + 可注入时钟，HTTP 层负责阻塞等待结果。
 */
class ConnectGate(
    private val clock: () -> Long = System::currentTimeMillis,
    private val timeoutMs: Long = TIMEOUT_MS,
) {
    data class Pending(val id: Long, val request: ConnectRequest, val createdAt: Long)

    enum class Decision { ALLOWED, REJECTED, TIMED_OUT }

    private var pending: Pending? = null
    private var nextId = 1L
    private var decision: Decision? = null

    /** 尝试登记新请求：成功返回 Pending；已有未过期待确认返回 null（调用方回 409）。 */
    @Synchronized
    fun tryBegin(request: ConnectRequest): Pending? {
        val cur = pending
        if (cur != null && !isExpired(cur)) return null
        val p = Pending(nextId++, request, clock())
        pending = p; decision = null
        return p
    }

    /** 当前待确认请求（已过期视为无）。UI 弹窗/通知动作据此展示。 */
    @Synchronized
    fun current(): Pending? = pending?.takeIf { !isExpired(it) }

    /** 用户点允许/拒绝。id 不匹配（旧弹窗）或已过期返回 false，不影响当前请求。 */
    @Synchronized
    fun resolve(id: Long, allowed: Boolean): Boolean {
        val cur = pending ?: return false
        if (cur.id != id || isExpired(cur)) return false
        if (decision != null) return false
        decision = if (allowed) Decision.ALLOWED else Decision.REJECTED
        return true
    }

    /** HTTP 层轮询/等待时查结果：未决且未超时返回 null；决了或超时返回决定并释放门。 */
    @Synchronized
    fun poll(id: Long): Decision? {
        val cur = pending ?: return Decision.TIMED_OUT
        if (cur.id != id) return Decision.TIMED_OUT
        val d = decision
        if (d != null) { pending = null; decision = null; return d }
        if (isExpired(cur)) { pending = null; return Decision.TIMED_OUT }
        return null
    }

    private fun isExpired(p: Pending): Boolean = clock() - p.createdAt >= timeoutMs

    companion object { const val TIMEOUT_MS = 60_000L }
}
