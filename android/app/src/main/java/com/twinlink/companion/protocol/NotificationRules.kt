package com.twinlink.companion.protocol

/** 验证码识别：关键词附近的 4–8 位数字。宁可漏标，不可把金额/单号误标成验证码。 */
object VerificationCode {
    private val KEYWORDS = listOf("验证码", "校验码", "动态码", "verification code", "verify code", "otp", "code is", "code:")
    private val DIGITS = Regex("""(?<!\d)(\d{4,8})(?!\d)""")
    // 数字在关键词之前时，中间须有连接词（如 "123456 is your verification code"、
    // "884821 是您的验证码"），否则更像金额/单号，不误标。
    private val BEFORE_LINK = Regex("""(?i)(is|was|为|是|：|:)""")

    fun extract(title: String, text: String): String? {
        val haystack = "$title $text"
        val lower = haystack.lowercase()
        // 所有关键词出现位置（英文关键词要求词边界，避免 "hotpot" 里的 otp 误触发）
        val occurrences = mutableListOf<Pair<Int, Int>>() // start to end
        for (kw in KEYWORDS) {
            var from = 0
            while (true) {
                val idx = lower.indexOf(kw, from)
                if (idx < 0) break
                val end = idx + kw.length
                val ascii = kw.all { it.code < 128 }
                val boundaryOk = !ascii ||
                    ((idx == 0 || !lower[idx - 1].isLetter()) &&
                        (end >= lower.length || !lower[end].isLetter()))
                if (boundaryOk) occurrences += idx to end
                from = idx + 1
            }
        }
        if (occurrences.isEmpty()) return null
        occurrences.sortBy { it.first }
        // 先找关键词之后 50 字内的数字（最常见格式）
        for ((start, _) in occurrences) {
            val to = (start + 50).coerceAtMost(haystack.length)
            DIGITS.find(haystack.substring(start, to))?.let { return it.groupValues[1] }
        }
        // 再找关键词之前的数字：紧邻关键词、中间只有连接词且无其他数字
        for ((start, _) in occurrences) {
            val from = (start - 40).coerceAtLeast(0)
            val prefix = haystack.substring(from, start)
            val match = DIGITS.findAll(prefix).lastOrNull() ?: continue
            val between = prefix.substring(match.range.last + 1)
            if (between.length <= 24 && between.none { it.isDigit() } &&
                BEFORE_LINK.containsMatchIn(between)
            ) return match.groupValues[1]
        }
        return null
    }
}

/** 通知过滤：哪些通知值得同步到电脑。 */
object NotificationFilter {
    /** 系统常驻类包名（充电/截图等噪音），默认不同步 */
    private val IGNORED_PACKAGES = setOf("android", "com.android.systemui")

    fun shouldSync(
        packageName: String,
        ownPackage: String,
        title: String,
        text: String,
        isOngoing: Boolean,
        isGroupSummary: Boolean,
    ): Boolean {
        if (packageName.isBlank()) return false
        if (packageName == ownPackage) return false
        if (packageName in IGNORED_PACKAGES) return false
        if (isOngoing) return false          // 播放器/下载进度等常驻通知
        if (isGroupSummary) return false     // 分组汇总与子通知重复
        if (title.isBlank() && text.isBlank()) return false
        return true
    }
}

/** 接收文件名清洗：防路径穿越，保留中文与常见符号。 */
object FileNames {
    fun sanitize(raw: String): String {
        val base = raw.replace('\\', '/').substringAfterLast('/').trim()
        val cleaned = base.replace(Regex("""[\u0000-\u001F<>:"|?*]"""), "_")
            .trim('.', ' ')
        var result = cleaned.ifEmpty { "未命名文件" }.take(180)
        // 截断不得切开代理对（emoji 等），也不得留下结尾的点/空格
        if (result.isNotEmpty() && result.last().isHighSurrogate()) result = result.dropLast(1)
        result = result.trimEnd('.', ' ')
        return result.ifEmpty { "未命名文件" }
    }
}

/** 仅局域网：私网/回环/链路本地地址才允许连接。 */
object Lan {
    fun isPrivateOrLoopback(host: String): Boolean {
        val h = host.trim().lowercase()
        if (h == "localhost" || h == "::1") return true
        if (h.contains(':')) return isPrivateIpv6(h)
        // 严格点分十进制：拒绝 "+192"、"0192"、空段等非规范写法
        val rawParts = h.split('.')
        if (rawParts.size != 4) return false
        val parts = rawParts.map { part ->
            if (part.isEmpty() || part.length > 3 || !part.all { it.isDigit() }) return false
            if (part.length > 1 && part[0] == '0') return false
            part.toInt()
        }
        if (parts.any { it !in 0..255 }) return false
        val (a, b) = parts
        return a == 127 || a == 10 || (a == 172 && b in 16..31) ||
            (a == 192 && b == 168) || (a == 169 && b == 254) || (a == 100 && b in 64..127)
    }

    /** IPv6 唯一本地 fc00::/7 与链路本地 fe80::/10（去掉 %zone 后缀判断）。 */
    private fun isPrivateIpv6(host: String): Boolean {
        val addr = host.substringBefore('%')
        val first = addr.substringBefore(':')
        if (first.isEmpty()) return false // "::" 未指定地址等不放行（::1 已在上层处理）
        val hextet = first.toIntOrNull(16) ?: return false
        return hextet in 0xfc00..0xfdff || hextet in 0xfe80..0xfebf
    }
}
