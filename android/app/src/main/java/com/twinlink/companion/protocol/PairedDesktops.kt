package com.twinlink.companion.protocol

import org.json.JSONArray
import org.json.JSONObject

/** 一条已配对桌面记录（多设备：手机最多记 [PairedDesktops.MAX] 台电脑）。 */
data class PairedDesktop(
    val token: String,
    val desktopName: String,
    val desktopHost: String,
    val desktopPort: Int,
) {
    fun toJsonObject(): JSONObject = JSONObject().apply {
        put("token", token); put("desktopName", desktopName)
        put("desktopHost", desktopHost); put("desktopPort", desktopPort)
    }

    companion object {
        fun fromJsonObject(o: JSONObject): PairedDesktop? {
            val token = o.optString("token")
            val host = o.optString("desktopHost")
            val port = o.optInt("desktopPort", 0)
            if (!PairingSession.isValidTokenFormat(token)) return null
            if (!Lan.isPrivateOrLoopback(host) || port !in 1..65535) return null
            return PairedDesktop(token, o.optString("desktopName", "电脑").ifEmpty { "电脑" }, host, port)
        }
    }
}

/**
 * 已配对桌面列表（上限 4 台）。同一台电脑只显示一条：身份判定见 [sameIdentity]——
 * 同 token、同 host、或规范化后同名字（换 IP / 热点与 Wi-Fi 两网段 / mDNS 名与 IP
 * 两种地址 / 电脑端重启换端口 / 名字写法变体如「bai的MacBook Pro」与
 * 「bai's MacBook Pro」「bais-macbook-pro.local」重配）都算同一台，重新配对替换
 * 旧记录、换新 token，不再多出一条重复行、也不占上限名额。旧版本已存下的重复行
 * 在读取（[fromJson]/Settings）与界面渲染时都会收敛成一条。满 4 台再加新桌面
 * 返回 Full，调用方回 409 pairing_full 并提示先删一台。
 * 发送/同步只作用于「当前电脑」（见 protocol.CurrentTarget），其余只显示在线状态。
 */
object PairedDesktops {
    const val MAX = 4

    enum class AddResult { ADDED, REPLACED, FULL }

    /**
     * 名字规范化：同一台电脑在不同入口报的名字写法不一，须先抹平再比——
     * 大小写、全角/半角空白与标点、空格/连字符/下划线分隔（「MacBook Pro」与
     * 「macbook-pro」）、所有格（「bai的…」与「bai's …」）、mDNS 冲突后缀
     * 「 (2)」/「（2）」、主机名后缀「.local」。抹平后仍不同的名字才算不同电脑。
     */
    fun normalizeName(name: String): String {
        // 全角字母/数字/标点折半角（ＭａｃＢｏｏｋ Ｐｒｏ 与 MacBook Pro 同一台）
        var s = name.trim().map { ch ->
            when {
                ch in '！'..'～' -> (ch.code - 0xFEE0).toChar()
                ch == '　' -> ' '
                else -> ch
            }
        }.joinToString("").lowercase()
        if (s.endsWith(".local")) s = s.dropLast(".local".length)
        // mDNS 同名冲突时系统自动加的序号后缀（半角/全角括号）
        s = s.replace(Regex("""\s*[（(]\d+[）)]\s*$"""), "")
        // 所有格：bai's / bai’ s / bai的 → bai
        s = s.replace(Regex("""['’ʼ]\s*s(?=[\s\-_]|$)"""), "")
        s = s.replace("的", "")
        // 主机名形态把所有格撇号丢了只剩 s（bais-macbook-pro）：词尾 s 在分隔符前
        // 一律抹掉，两边同规则（windows-pc 与 Windows PC 也因此对齐）
        s = s.replace(Regex("""(?<=[a-z])s(?=[\s\-_])"""), "")
        // 分隔符与标点全抹掉：空格（含全角）、连字符、下划线、点、撇号、括号、中英文标点
        s = s.replace(Regex("""[\s\-_.'’ʼ()（）\[\]【】,，。、·・:：;；!！?？/\\|@#~～]+"""), "")
        // 泛称后缀不作身份：「新电脑」与「新」、「bai电脑」与「bai」同一台；
        // 只剩泛称本身（「电脑」）时保留，仍走泛称不按名合并的规则
        for (suffix in listOf("电脑", "computer", "desktop")) {
            if (s.length > suffix.length && s.endsWith(suffix)) {
                s = s.dropLast(suffix.length); break
            }
        }
        return s
    }

    /**
     * 规范化名字是否指同一台：完全相同，或一方是另一方的后缀且短方够具体
     * （「MacBook Pro」是「bai的MacBook Pro」的后缀——一处只报型号、一处带
     * 机主名，仍是同一台；短方至少 6 字且非泛称，防「Mac」这类短名误并，
     * 两位机主同型号「bai…/li…MacBook Pro」互不为后缀、不会误并）。
     */
    fun nameMatches(normalizedA: String, normalizedB: String): Boolean {
        if (normalizedA.isEmpty() || normalizedB.isEmpty()) return false
        if (normalizedA in GENERIC_NAMES || normalizedB in GENERIC_NAMES) return false
        if (normalizedA == normalizedB) return true
        val (short, long) = if (normalizedA.length <= normalizedB.length)
            normalizedA to normalizedB else normalizedB to normalizedA
        return short.length >= 6 && long.endsWith(short)
    }

    /** host 规范化：大小写不敏感、去掉 mDNS 的 .local 后缀与尾点。 */
    fun normalizeHost(host: String): String {
        var s = host.trim().lowercase().trimEnd('.')
        if (s.endsWith(".local")) s = s.dropLast(".local".length)
        return s
    }

    /**
     * 泛称名字不作身份依据：没报名字的电脑都叫「电脑」，按名合并会把两台不同的
     * 无名电脑误并成一台；这类只认 token / host。规范化后判定（「我的电脑」不算泛称）。
     */
    private val GENERIC_NAMES = setOf("", "电脑", "desktop", "computer", "pc", "mac", "windows")

    fun isGenericName(name: String): Boolean = normalizeName(name) in GENERIC_NAMES

    /**
     * 两条记录是不是同一台电脑（任一命中即同一台）：
     * - token 相同（配对标识）；
     * - host 相同（同一地址重配，哪怕名字/端口变了；IP 被别的电脑复用时，
     *   新配对替换掉早已失效的旧记录正是想要的）；
     * - 规范化后非泛称名字相同（同一台换 IP/网段/端口重配；同名两台真机
     *   本就无法靠名字区分，老板口径是已配对列表只显示一台）；
     * - 一条的名字与另一条的主机名（.local 前段）规范化后相同
     *   （一条记显示名、一条记主机名的残留重复行）。
     */
    fun sameIdentity(a: PairedDesktop, b: PairedDesktop): Boolean {
        if (a.token.isNotEmpty() && constantTimeEquals(a.token, b.token)) return true
        val hostA = normalizeHost(a.desktopHost)
        val hostB = normalizeHost(b.desktopHost)
        if (hostA.isNotEmpty() && hostA == hostB) return true
        val nameA = normalizeName(a.desktopName)
        val nameB = normalizeName(b.desktopName)
        if (nameMatches(nameA, nameB)) return true
        // 名字 ↔ 主机名交叉：host 是主机名形态（非 IP）时与对方名字比
        val hostNameA = normalizeName(hostA.substringBefore('.'))
        val hostNameB = normalizeName(hostB.substringBefore('.'))
        if (nameMatches(nameA, hostNameB)) return true
        if (nameMatches(nameB, hostNameA)) return true
        return false
    }

    /** 扫码前判断这台是不是已配对的同一台（满员时同台重配不该被上限挡住）。 */
    fun isKnown(list: List<PairedDesktop>, name: String, host: String, port: Int): Boolean =
        list.any { sameIdentity(it, PairedDesktop("", name, host, port)) }

    /**
     * 合并重复记录（旧版本已存下的重复行在读取时收敛成一条）：同身份一组只留一条，
     * 位置取组内第一条（列表顺序/当前高亮位置不跳），内容取组内最后一条
     * （后配对的 token/地址最新）；[preferredToken] 所在组改留该条
     * （如刚经 mDNS 校验更新了地址的那条，不被旧重复行覆盖回去）。
     */
    fun dedupe(list: List<PairedDesktop>, preferredToken: String? = null): List<PairedDesktop> {
        val groups = mutableListOf<MutableList<PairedDesktop>>()
        for (entry in list) {
            // 一条记录可能同时桥接两组（名字像甲组、地址像乙组），须把两组并成一组
            val matching = groups.filter { g -> g.any { sameIdentity(it, entry) } }
            if (matching.isEmpty()) {
                groups.add(mutableListOf(entry))
            } else {
                matching.first().add(entry)
                matching.drop(1).forEach { other ->
                    matching.first().addAll(other); groups.remove(other)
                }
            }
        }
        return groups.map { group ->
            group.firstOrNull { preferredToken != null && constantTimeEquals(it.token, preferredToken) }
                ?: group.last()
        }
    }

    fun addOrReplace(list: List<PairedDesktop>, entry: PairedDesktop): Pair<List<PairedDesktop>, AddResult> {
        val clean = dedupe(list)
        val idx = clean.indexOfFirst { sameIdentity(it, entry) }
        if (idx >= 0) {
            // 同台的其余重复行一并去掉，只留新记录一条（位置不变）
            val rest = clean.filterIndexed { i, it -> i != idx && !sameIdentity(it, entry) }
            return rest.toMutableList().also { it.add(idx.coerceAtMost(rest.size), entry) } to
                AddResult.REPLACED
        }
        if (clean.size >= MAX) return clean to AddResult.FULL
        return (clean + entry) to AddResult.ADDED
    }

    /** mDNS 认回换 IP/端口后更新地址：更新后若与另一条重复行撞身份，合并只留更新后这条。 */
    fun updateHost(
        list: List<PairedDesktop>, token: String, newHost: String, newPort: Int? = null,
    ): List<PairedDesktop> =
        dedupe(list.map {
            if (constantTimeEquals(it.token, token))
                it.copy(desktopHost = newHost, desktopPort = newPort ?: it.desktopPort)
            else it
        }, preferredToken = token)

    /**
     * 「当前桌面」是发送/同步的唯一目标（状态卡主显示它），
     * 点选一行即切换；断开单台不影响其他台。
     * 点选一条记录 = 设为当前 + ping 探活；记录不存在返回 null（界面不切换）。
     */
    fun selectCurrent(list: List<PairedDesktop>, token: String?): PairedDesktop? =
        list.firstOrNull { token != null && constantTimeEquals(it.token, token) }

    /** 解析当前桌面：标记的记录还在就用它，被删/未标记时回退列表第一台；空列表 null。 */
    fun resolveCurrent(list: List<PairedDesktop>, currentToken: String?): PairedDesktop? =
        selectCurrent(list, currentToken) ?: list.firstOrNull()

    /**
     * 解除一台：同身份整组一并去掉——只删点中的那条 token，另一条重复行
     * 会在列表里「复活」成同一台电脑的第二行。按传递闭包删：甲~乙（同名）、
     * 乙~丙（同址）时甲与丙未必直接同身份，但三条是同一台，须整组删净，
     * 不能留下丙复活。其他电脑不受影响。
     */
    fun removeByToken(list: List<PairedDesktop>, token: String): List<PairedDesktop> {
        val target = list.firstOrNull { constantTimeEquals(it.token, token) }
            ?: return list
        val group = mutableListOf(target)
        var grew = true
        while (grew) {
            grew = false
            for (entry in list) {
                if (entry !in group && group.any { sameIdentity(it, entry) }) {
                    group.add(entry); grew = true
                }
            }
        }
        return list.filterNot { it in group }
    }

    /** 按 token 查配对记录（鉴权用，定长比较）。 */
    fun findByToken(list: List<PairedDesktop>, token: String?): PairedDesktop? {
        if (token.isNullOrEmpty()) return null
        return list.firstOrNull { constantTimeEquals(it.token, token) }
    }

    fun toJson(list: List<PairedDesktop>): String =
        JSONArray().apply { list.forEach { put(it.toJsonObject()) } }.toString()

    /** 解析持久化 JSON 原始条目（未去重，仅供读取迁移时重映射当前台）；坏数据跳过，绝不崩。 */
    fun parseRaw(s: String?): List<PairedDesktop> {
        if (s.isNullOrBlank()) return emptyList()
        return try {
            val arr = JSONArray(s)
            (0 until arr.length()).mapNotNull { i ->
                arr.optJSONObject(i)?.let { PairedDesktop.fromJsonObject(it) }
            }
        } catch (e: Exception) { emptyList() }
    }

    /** 解析持久化 JSON：坏数据/非法条目跳过、重复记录合并成一条，绝不崩。 */
    fun fromJson(s: String?): List<PairedDesktop> = dedupe(parseRaw(s)).take(MAX)

    /**
     * 去重/替换后当前台 token 的重映射：当前台那条被合并掉时，改指合并后保留的
     * 同一台记录，当前高亮不跳到别的电脑；当前台还在或本就不存在则原样返回。
     */
    fun remapCurrentToken(
        before: List<PairedDesktop>, after: List<PairedDesktop>, currentToken: String?,
    ): String? {
        if (currentToken == null) return null
        if (after.any { constantTimeEquals(it.token, currentToken) }) return currentToken
        val old = before.firstOrNull { constantTimeEquals(it.token, currentToken) }
            ?: return currentToken
        return after.firstOrNull { sameIdentity(it, old) }?.token ?: currentToken
    }
}
