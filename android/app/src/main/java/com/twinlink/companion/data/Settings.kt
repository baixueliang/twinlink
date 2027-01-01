package com.twinlink.companion.data

import android.content.Context
import android.os.Build
import com.twinlink.companion.protocol.Outbox
import com.twinlink.companion.protocol.PairedDesktop
import com.twinlink.companion.protocol.PairedDesktops
import com.twinlink.companion.protocol.SyncSettings

/**
 * 本地设置：多桌面配对记录（上限 4）、同步开关、待应用剪贴板、引导状态。
 * token 只存本机 SharedPreferences（应用私有）。
 * 旧版单桌面字段（desktopName/desktopHost/desktopPort/token）在首次读取时自动迁移为列表首条。
 */
class Settings(context: Context) {
    private val prefs = context.getSharedPreferences("twinlink", Context.MODE_PRIVATE)

    var phoneName: String
        get() = prefs.getString("phoneName", null) ?: Build.MODEL ?: "Android 手机"
        set(v) = prefs.edit().putString("phoneName", v).apply()

    /**
     * 本机稳定身份：首次启动生成 UUID 并持久化，扫码/connect 配对时带给电脑，
     * 电脑靠它认同一台手机（换 IP 重配不占名额、替换旧 token）。
     * 只在本机生成、不含硬件标识；卸载重装会换新身份（按新设备计）。
     */
    val deviceId: String
        get() {
            prefs.getString("deviceId", null)?.takeIf { it.isNotBlank() }?.let { return it }
            val id = java.util.UUID.randomUUID().toString()
            prefs.edit().putString("deviceId", id).apply()
            return id
        }

    // ---- 多桌面配对记录 ----
    @Volatile private var pairingsCache: List<PairedDesktop>? = null

    val pairings: List<PairedDesktop>
        get() {
            pairingsCache?.let { return it }
            val raw = PairedDesktops.parseRaw(prefs.getString("pairings", null))
            var list = PairedDesktops.dedupe(raw).take(PairedDesktops.MAX)
            if (list != raw) {
                // 旧版本存下的同电脑重复行：合并成一条落盘，当前台高亮重映射到保留条
                currentDesktopToken =
                    PairedDesktops.remapCurrentToken(raw, list, currentDesktopToken)
                persistPairings(list)
            }
            if (list.isEmpty()) { // 迁移旧版单桌面记录
                val token = prefs.getString("token", null)
                val host = prefs.getString("desktopHost", null)
                val port = prefs.getInt("desktopPort", 0)
                if (token != null && host != null && port in 1..65535) {
                    list = listOf(PairedDesktop(token,
                        prefs.getString("desktopName", null) ?: "电脑", host, port))
                    persistPairings(list)
                }
            }
            pairingsCache = list
            return list
        }

    val isPaired: Boolean get() = pairings.isNotEmpty()

    /** 新增/替换一条配对记录；满 4 台且为新桌面返回 FULL（列表不变）。 */
    @Synchronized
    fun addPairing(entry: PairedDesktop): PairedDesktops.AddResult {
        val before = pairings
        val (list, result) = PairedDesktops.addOrReplace(before, entry)
        if (result != PairedDesktops.AddResult.FULL) {
            persistPairings(list)
            // 同台重配换了 token：当前台若正是这台，高亮跟到新记录，不回退到别的电脑
            currentDesktopToken =
                PairedDesktops.remapCurrentToken(before, list, currentDesktopToken)
        }
        return result
    }

    /** mDNS 发现已配对电脑换了 IP 且 token 校验通过后，更新记录地址（token/名字不变）。 */
    @Synchronized
    fun updatePairingHost(token: String, newHost: String, newPort: Int? = null) {
        val before = pairings
        val list = PairedDesktops.updateHost(before, token, newHost, newPort)
        persistPairings(list)
        currentDesktopToken =
            PairedDesktops.remapCurrentToken(before, list, currentDesktopToken)
    }

    @Synchronized
    fun removePairingByToken(token: String) {
        // 整组删净（含同电脑重复行）；当前台正是被删组时清掉标记，不留旧 token 复活
        val next = PairedDesktops.removeByToken(pairings, token)
        persistPairings(next)
        if (currentDesktopToken != null &&
            next.none { it.token == currentDesktopToken }) currentDesktopToken = null
    }

    @Synchronized
    fun clearAllPairings() { persistPairings(emptyList()); currentDesktopToken = null }

    fun findByToken(token: String?): PairedDesktop? = PairedDesktops.findByToken(pairings, token)

    /**
     * 当前桌面标记（发送/同步的唯一目标 + 状态卡主显示）：只存 token，
     * 记录被断开后 resolveCurrent 自动回退第一台。
     */
    var currentDesktopToken: String?
        get() = prefs.getString("currentDesktopToken", null)
        set(v) = prefs.edit().putString("currentDesktopToken", v).apply()

    val currentDesktop: PairedDesktop?
        get() = PairedDesktops.resolveCurrent(pairings, currentDesktopToken)

    private fun persistPairings(list: List<PairedDesktop>) {
        pairingsCache = list
        prefs.edit().putString("pairings", PairedDesktops.toJson(list))
            .remove("desktopName").remove("desktopHost").remove("desktopPort").remove("token")
            .apply()
    }

    // ---- 同步开关（与桌面端经 /v1/settings 双向同步）----
    var syncSettings: SyncSettings
        get() = try {
            prefs.getString("syncSettings", null)?.let { SyncSettings.fromJson(it) } ?: SyncSettings()
        } catch (e: Exception) { SyncSettings() }
        set(v) = prefs.edit().putString("syncSettings", v.toJson()).apply()

    /** 首次三步引导是否已看过/跳过。 */
    var onboardingDone: Boolean
        get() = prefs.getBoolean("onboardingDone", false)
        set(v) = prefs.edit().putBoolean("onboardingDone", v).apply()

    /** 电脑发来的剪贴板：Android 10+ 后台不能写剪贴板，先存这里，用户打开 App 时应用。 */
    var pendingClipboard: String? get() = prefs.getString("pendingClipboard", null)
        set(v) = prefs.edit().putString("pendingClipboard", v).apply()

    /** 最近一次从电脑发来的图片里识别出的二维码内容（界面可一键复制）。 */
    var lastQrText: String? get() = prefs.getString("lastQrText", null)
        set(v) = prefs.edit().putString("lastQrText", v).apply()

    var lastEvent: String? get() = prefs.getString("lastEvent", null)
        set(v) = prefs.edit().putString("lastEvent", v).apply()

    // ---- 「发送到电脑」离线暂存队列（电脑上线后自动重发，见 protocol.Outbox）----
    @Volatile private var outboxCache: List<Outbox.Item>? = null

    val outbox: List<Outbox.Item>
        get() = outboxCache ?: Outbox.fromJson(prefs.getString("outbox", null))
            .also { outboxCache = it }

    @Synchronized
    fun persistOutbox(items: List<Outbox.Item>) {
        outboxCache = items
        prefs.edit().putString("outbox", Outbox.toJson(items)).apply()
    }
}
