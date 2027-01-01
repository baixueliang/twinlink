package com.twinlink.companion.protocol

/**
 * 热点直连（方式 6，见 docs/connection-design.md 与 docs/protocol.md「热点直连」）纯逻辑：
 * Wi-Fi 二维码内容、手填热点校验、系统开热点失败原因 → 中文说明 + 下一步。
 * 真正调用 WifiManager.startLocalOnlyHotspot 的是 net.HotspotController（Android 层）。
 */
object Hotspot {

    /** 一组可展示给电脑加入的热点凭据。password 为空表示开放网络（无密码）。 */
    data class Credentials(val ssid: String, val password: String) {
        val isOpen: Boolean get() = password.isEmpty()
    }

    /**
     * 标准 Wi-Fi 二维码内容：`WIFI:T:WPA;S:<名>;P:<密码>;;`，
     * 电脑系统相机/设置、手机相机都能认。名/密码里的 `\ ; , : "` 须反斜杠转义，
     * 否则扫码方会把字段截断。开放网络用 `T:nopass` 且不带 P 字段。
     */
    fun wifiQrPayload(creds: Credentials): String {
        val s = escape(creds.ssid)
        return if (creds.isOpen) "WIFI:T:nopass;S:$s;;"
        else "WIFI:T:WPA;S:$s;P:${escape(creds.password)};;"
    }

    private fun escape(raw: String): String = buildString {
        for (c in raw) {
            if (c in "\\;,:\"") append('\\')
            append(c)
        }
    }

    /**
     * 系统 LocalOnlyHotspot 返回的 SSID 在旧 API 上带双引号包裹（如 `"AndroidShare_1234"`），
     * 展示/拼二维码前去掉。手填输入也走同一清洗（去首尾空白与成对引号）。
     */
    fun cleanSsid(raw: String?): String {
        var s = raw?.trim().orEmpty()
        if (s.length >= 2 && s.first() == '"' && s.last() == '"') s = s.substring(1, s.length - 1)
        return s.trim()
    }

    sealed interface ManualResult {
        data class Ok(val creds: Credentials) : ManualResult
        data class Err(val userMessage: String) : ManualResult
    }

    /**
     * 手动开系统热点后手填名/密码的校验：热点名必填（≤32 字节，802.11 上限）；
     * 密码留空 = 开放网络，否则 8–63 位（WPA 规则）。错误文案直接给用户看。
     */
    fun validateManual(ssidRaw: String, passwordRaw: String): ManualResult {
        val ssid = cleanSsid(ssidRaw)
        val password = passwordRaw.trim()
        if (ssid.isEmpty()) return ManualResult.Err("请填写热点名称（在系统热点设置里能看到）")
        if (ssid.toByteArray(Charsets.UTF_8).size > 32)
            return ManualResult.Err("热点名称太长（最多 32 字节），请核对后重新填写")
        if (password.isNotEmpty() && password.length !in 8..63)
            return ManualResult.Err("热点密码应为 8–63 位；没有密码请留空")
        return ManualResult.Ok(Credentials(ssid, password))
    }

    // WifiManager.LocalOnlyHotspotCallback.onFailed 的 reason 取值（与系统常量一致，
    // 纯逻辑层不依赖 Android 类，故在此镜像数值，改系统定义时同步）。
    const val FAIL_NO_CHANNEL = 1          // ERROR_NO_CHANNEL
    const val FAIL_GENERIC = 2             // ERROR_GENERIC
    const val FAIL_INCOMPATIBLE_MODE = 3   // ERROR_INCOMPATIBLE_MODE
    const val FAIL_TETHERING_DISALLOWED = 4 // ERROR_TETHERING_DISALLOWED

    /** 开热点失败 → 「原因 + 下一步」，界面原样展示并展开手动开热点降级区。 */
    fun failureMessage(reason: Int): String = when (reason) {
        FAIL_NO_CHANNEL ->
            "手机暂时开不了热点（无线信道被占用）。下一步：关掉手机上正在用的热点/VPN 后重试，或按下方引导手动开系统热点。"
        FAIL_INCOMPATIBLE_MODE ->
            "手机当前模式不允许开热点（可能已开着系统热点或飞行模式）。下一步：关掉飞行模式/已有热点后重试，或按下方引导手动开系统热点。"
        FAIL_TETHERING_DISALLOWED ->
            "这台手机不允许 App 开热点（厂商或套餐限制）。下一步：按下方引导到系统设置手动开热点，再把热点名和密码填回来展示。"
        else ->
            "手机开热点失败（系统错误 $reason）。下一步：重试一次；仍不行就按下方引导手动开系统热点。"
    }

    /** 热点开启期间必须明说的代价（电脑侧无原 Wi-Fi 网）。 */
    const val NO_INTERNET_WARNING =
        "注意：电脑连上这个热点期间，就没有原来的 Wi-Fi 网络了（上不了外网，除非电脑还插着网线）；" +
            "这个热点只用来让手机和电脑互连，不共享手机流量。用完点「关闭热点」，再把电脑切回原来的 Wi-Fi。"

    /** 电脑连上热点后的下一步（复用扫描手机/App 扫码建同步通道）。 */
    const val AFTER_JOIN_HINT =
        "电脑加入热点后，打开电脑端 TwinLink「扫描手机」点这台手机（手机会弹确认），" +
            "或到「连接」页扫电脑二维码，即可完成连接。"
}
