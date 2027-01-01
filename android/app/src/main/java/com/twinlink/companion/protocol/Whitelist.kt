package com.twinlink.companion.protocol

/**
 * 通知白名单选 App 的纯逻辑：已装应用列表排序/搜索/勾选合并。
 * importantApps 字段沿用第一批（包名列表，上限 [SyncSettings.MAX_IMPORTANT_APPS]），
 * 只是选择来源从「预置清单」扩到「手机上已装的应用」。
 */
data class InstalledAppInfo(val label: String, val packageName: String, val installed: Boolean = true)

object Whitelist {
    /**
     * 选 App 弹窗的展示列表：已勾选的排前面（哪怕已卸载也保留，标 installed=false，
     * 用户能看到并取消勾选），其余按名称排序；query 非空时按名称/包名过滤（不分大小写）。
     * 同包名去重（已装的优先于未装占位）。
     */
    fun pickerList(
        installed: List<InstalledAppInfo>,
        selected: List<String>,
        query: String = "",
        presetLabels: Map<String, String> = PRESET_IMPORTANT_APPS.associate { it.second to it.first },
    ): List<InstalledAppInfo> {
        val byPkg = LinkedHashMap<String, InstalledAppInfo>()
        for (app in installed) if (app.packageName.isNotBlank()) byPkg.putIfAbsent(app.packageName, app)
        for (pkg in selected) {
            if (pkg !in byPkg) byPkg[pkg] = InstalledAppInfo(presetLabels[pkg] ?: pkg, pkg, installed = false)
        }
        val selectedSet = selected.toSet()
        val q = query.trim().lowercase()
        return byPkg.values
            .filter { q.isEmpty() || it.label.lowercase().contains(q) || it.packageName.lowercase().contains(q) }
            .sortedWith(compareByDescending<InstalledAppInfo> { it.packageName in selectedSet }
                .thenBy { it.label.lowercase() }.thenBy { it.packageName })
    }

    sealed interface ToggleResult {
        data class Ok(val selected: List<String>) : ToggleResult
        /** 已达上限，再勾选会被截断丢弃——明确告知界面提示用户，而不是悄悄不生效。 */
        data object Full : ToggleResult
    }

    /** 勾选/取消一个应用。取消永远成功；勾选时已满上限返回 Full 且列表不变。 */
    fun toggle(selected: List<String>, packageName: String, checked: Boolean): ToggleResult {
        val cur = SyncSettings.sanitizeApps(selected)
        if (!checked) return ToggleResult.Ok(cur.filterNot { it == packageName })
        if (packageName in cur) return ToggleResult.Ok(cur)
        if (cur.size >= SyncSettings.MAX_IMPORTANT_APPS) return ToggleResult.Full
        return ToggleResult.Ok(SyncSettings.sanitizeApps(cur + packageName))
    }
}

/**
 * 保活引导的纯逻辑部分：各厂商「自启动/后台管理」设置页的候选入口。
 * 状态检测尽力而为：电池白名单可查（PowerManager），自启动各厂商无统一 API，
 * 界面只能显示「需手动确认」并给跳转入口，跳不过去时回退到应用详情页。
 */
object KeepAlive {
    data class SettingsTarget(val packageName: String, val className: String)

    /** 按厂商（Build.MANUFACTURER 小写）给自启动设置页候选，界面逐个试、失败回退应用详情。 */
    fun autostartTargets(manufacturer: String): List<SettingsTarget> = when (manufacturer.lowercase().trim()) {
        "vivo", "iqoo" -> listOf(
            SettingsTarget("com.vivo.permissionmanager",
                "com.vivo.permissionmanager.activity.BgStartUpManagerActivity"),
            SettingsTarget("com.iqoo.secure",
                "com.iqoo.secure.ui.phoneoptimize.BgStartUpManager"),
            SettingsTarget("com.vivo.permissionmanager",
                "com.vivo.permissionmanager.activity.PurviewTabActivity"),
        )
        "xiaomi", "redmi", "poco" -> listOf(
            SettingsTarget("com.miui.securitycenter",
                "com.miui.permcenter.autostart.AutoStartManagementActivity"),
        )
        "oppo", "oneplus", "realme" -> listOf(
            SettingsTarget("com.coloros.safecenter",
                "com.coloros.safecenter.permission.startup.StartupAppListActivity"),
            SettingsTarget("com.oppo.safe",
                "com.oppo.safe.permission.startup.StartupAppListActivity"),
        )
        "huawei", "honor" -> listOf(
            SettingsTarget("com.huawei.systemmanager",
                "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity"),
            SettingsTarget("com.huawei.systemmanager",
                "com.huawei.systemmanager.optimize.process.ProtectActivity"),
        )
        "samsung" -> listOf(
            SettingsTarget("com.samsung.android.lool",
                "com.samsung.android.sm.ui.battery.BatteryActivity"),
        )
        "meizu" -> listOf(
            SettingsTarget("com.meizu.safe", "com.meizu.safe.permission.SmartBGActivity"),
        )
        else -> emptyList()
    }
}
