package com.twinlink.companion.protocol

/**
 * 首页 tab 页（安卓简约化 2026-12-31）：四 tab 连接/发送/同步/设置。
 * 安卓没有投屏任务，不单独成页——投屏只在连接页顶部一行说明
 * （「投屏在电脑端发起」）。旧版保存的 "mirror" key 回落连接页。
 * 每页一个独立滚动容器，切换 tab 一律从该页顶部开始。
 * 这里只管 tab 身份与顺序（纯逻辑可单测），页面显隐与回顶在 MainActivity。
 */
enum class HomeTab(val key: String) {
    CONNECT("connect"),
    SEND("send"),
    SYNC("sync"),
    SETTINGS("settings");

    companion object {
        /** 恢复上次选中的 tab（旋转/重建后仍停在同一页顶部）；未知/空值（含旧投屏页）回落连接页。 */
        fun fromKey(key: String?): HomeTab =
            values().firstOrNull { it.key == key } ?: CONNECT
    }
}

/**
 * 连接方式（路由键，不再是宫格）：App 扫码是连接页唯一扫码入口（S），
 * 输入同步码在其下折叠（B），扫描手机/手机原生扫码/USB 在「其他连接
 * 方式」折叠内（B/C，原生扫码与 USB 安卓只给一行说明+步骤），
 * 热点直连在设置页。goConnect 按此键定位到对应位置。
 */
enum class ConnMethod(
    val key: String,
    val title: String,
    val channel: String,
    val scene: String,
) {
    NATIVE_QR("native_qr", "手机原生扫码", "投屏", "首次无线投屏，手机系统扫电脑"),
    APP_QR("app_qr", "App 扫码", "同步", "首次同步配对，手机 App 扫电脑"),
    SYNC_CODE("sync_code", "输入同步码", "同步备选", "扫不了码时，把同步码输到电脑"),
    USB("usb", "USB 插线", "投屏", "无 Wi-Fi / 救急 / 首次授权"),
    HOTSPOT("hotspot", "热点直连", "投屏 + 同步", "无路由器、户外、出差时用"),
    SCAN_PHONE("scan_phone", "扫描手机", "同步", "同一 Wi-Fi，电脑找到这台手机");

    companion object {
        /** 安卓默认停在 App 扫码（同步主入口）；未知/空值回落 App 扫码。 */
        fun fromKey(key: String?): ConnMethod =
            values().firstOrNull { it.key == key } ?: APP_QR
    }
}

/**
 * 同步状态条文案（术语统一）：状态只说「已连接/未连接」（配对失效、
 * 检查中是具体原因，保留），恢复动作只说「重新连接」。
 * 状态条只报状态+补法，永不放断开（断开进设备行 ⋯ / 设置高级）。
 */
object ChannelBarText {
    data class Channel(val on: Boolean, val detail: String, val fixTitle: String?)

    /** 同步状态：[hasCurrent] 是否已有配对电脑，[state] 当前电脑同步状态。 */
    fun sync(hasCurrent: Boolean, state: SyncState): Channel = when {
        !hasCurrent -> Channel(on = false, detail = "未连接", fixTitle = "去扫码")
        state == SyncState.ONLINE -> Channel(on = true, detail = "已连接", fixTitle = null)
        state == SyncState.UNKNOWN -> Channel(on = false, detail = "检查中", fixTitle = null)
        state == SyncState.TOKEN_INVALID ->
            Channel(on = false, detail = "配对失效", fixTitle = "去扫码")
        else -> Channel(on = false, detail = "未连接", fixTitle = null)
    }

    /** 状态条右侧钮：已连接隐藏（null），其余「重新连接」。 */
    fun actionTitle(hasCurrent: Boolean, state: SyncState): String? =
        if (hasCurrent && state == SyncState.ONLINE) null else "重新连接"
}
