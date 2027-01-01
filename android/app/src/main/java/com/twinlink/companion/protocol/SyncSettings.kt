package com.twinlink.companion.protocol

import org.json.JSONArray
import org.json.JSONObject

/** 通知同步模式：全部 / 只验证码 / 只重要应用。线缆值见 docs/protocol.md。 */
enum class NotificationMode(val wire: String) {
    ALL("all"), CODE("code"), IMPORTANT("important");
    companion object {
        fun fromWire(s: String?): NotificationMode? = entries.firstOrNull { it.wire == s }
    }
}

/** 重要应用预置清单（显示名 to 包名）：mode=important 时用户可勾选，默认全选。 */
val PRESET_IMPORTANT_APPS: List<Pair<String, String>> = listOf(
    "微信" to "com.tencent.mm",
    "支付宝" to "com.eg.android.AlipayGphone",
    "短信" to "com.android.mms",
    "短信（Google）" to "com.google.android.apps.messaging",
    "QQ" to "com.tencent.mobileqq",
    "企业微信" to "com.tencent.wework",
    "钉钉" to "com.alibaba.android.rimet",
    "飞书" to "com.ss.android.lark",
)

/**
 * 同步设置（四端统一协议，见 docs/protocol.md「同步设置」）。
 * 默认全开、mode=all、importantApps 为预置清单。任一端修改后 POST /v1/settings 推送对方。
 * verificationCodeAlways（第二批新增，默认 true）：白名单模式（important）下，
 * 白名单外应用的验证码通知是否仍放行；关掉则恢复第一批语义（只发白名单内应用，
 * 验证码也不例外）。all/code 模式不受此开关影响。旧端不传此字段时按 true 处理。
 */
data class SyncSettings(
    val clipboardDesktopToPhone: Boolean = true,
    val clipboardPhoneToDesktop: Boolean = true,
    val notificationSync: Boolean = true,
    val notificationMode: NotificationMode = NotificationMode.ALL,
    val importantApps: List<String> = PRESET_IMPORTANT_APPS.map { it.second },
    val verificationCodeAlways: Boolean = true,
) {
    fun toJson(): String = JSONObject().apply {
        put("clipboardDesktopToPhone", clipboardDesktopToPhone)
        put("clipboardPhoneToDesktop", clipboardPhoneToDesktop)
        put("notificationSync", notificationSync)
        put("notificationMode", notificationMode.wire)
        put("importantApps", JSONArray(importantApps))
        put("verificationCodeAlways", verificationCodeAlways)
    }.toString()

    /**
     * 通知是否应转发：总开关关一律不发；code 只发验证码；
     * important（白名单）发清单内应用，外加 verificationCodeAlways 开着时
     * 白名单外应用的验证码通知也放行（默认开；关掉即第一批的严格白名单语义）。
     */
    fun shouldForwardNotification(packageName: String, isVerificationCode: Boolean): Boolean {
        if (!notificationSync) return false
        return when (notificationMode) {
            NotificationMode.ALL -> true
            NotificationMode.CODE -> isVerificationCode
            NotificationMode.IMPORTANT -> packageName in importantApps ||
                (isVerificationCode && verificationCodeAlways)
        }
    }

    companion object {
        const val MAX_IMPORTANT_APPS = 50
        private val PACKAGE_RE = Regex("""[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+""")

        /** 清洗包名清单：只留合法包名、去重、截上限。 */
        fun sanitizeApps(raw: List<String>): List<String> =
            raw.map { it.trim() }.filter { PACKAGE_RE.matches(it) }
                .distinct().take(MAX_IMPORTANT_APPS)

        /** 完整解析（缺字段取默认值，非法 mode 抛错由调用方转 400）。 */
        fun fromJson(s: String): SyncSettings = applyPartial(SyncSettings(), s)

        /**
         * 部分更新合并：只覆盖 JSON 里出现的字段，未出现保持 [base]。
         * 类型不对/非法 mode 抛 IllegalArgumentException（调用方转 400 bad_request）。
         */
        fun applyPartial(base: SyncSettings, s: String): SyncSettings {
            val o = JSONObject(s)
            fun boolField(name: String, cur: Boolean): Boolean {
                if (!o.has(name) || o.isNull(name)) return cur
                val v = o.get(name)
                require(v is Boolean) { "$name must be boolean" }
                return v
            }
            val mode = if (o.has("notificationMode") && !o.isNull("notificationMode")) {
                val raw = o.get("notificationMode")
                require(raw is String) { "notificationMode must be string" }
                NotificationMode.fromWire(raw)
                    ?: throw IllegalArgumentException("bad notificationMode: $raw")
            } else base.notificationMode
            val apps = if (o.has("importantApps") && !o.isNull("importantApps")) {
                val arr = o.get("importantApps")
                require(arr is JSONArray) { "importantApps must be array" }
                sanitizeApps((0 until arr.length()).map { arr.optString(it) })
            } else base.importantApps
            return base.copy(
                clipboardDesktopToPhone = boolField("clipboardDesktopToPhone", base.clipboardDesktopToPhone),
                clipboardPhoneToDesktop = boolField("clipboardPhoneToDesktop", base.clipboardPhoneToDesktop),
                notificationSync = boolField("notificationSync", base.notificationSync),
                notificationMode = mode,
                importantApps = apps,
                verificationCodeAlways = boolField("verificationCodeAlways", base.verificationCodeAlways),
            )
        }
    }
}
