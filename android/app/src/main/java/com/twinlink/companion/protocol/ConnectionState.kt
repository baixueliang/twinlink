package com.twinlink.companion.protocol

import java.io.IOException
import java.net.ConnectException
import java.net.NoRouteToHostException
import java.net.SocketTimeoutException
import java.net.UnknownHostException

/**
 * 第三批：自动扫描 / 同步自愈 / 多设备当前目标 / 人话错误（纯逻辑，可单测）。
 *
 * 通道口径（与 docs/connection-design.md 一致，两通道互不冒充）：
 * - 同步通道（伴侣协议 49321/49322）：手机端可感知——ping 探活 + 带 token 校验
 *   （GET /v1/settings），状态如实显示「同步 ●」。
 * - 投屏通道（adb/scrcpy）：手机端没有可靠感知手段（无线调试开着 ≠ 已连接），
 *   界面明说「投屏状态请看电脑端」，绝不拿同步状态冒充投屏已连接。
 */

/** 一台已配对电脑的同步通道状态。 */
enum class SyncState {
    /** 还没检测过（刚打开 App、正在自动扫描）。 */
    UNKNOWN,
    /** ping 通且 token 校验通过，同步可用。 */
    ONLINE,
    /** ping 不通：电脑离线/不在同一网络/电脑端没开。 */
    OFFLINE,
    /** ping 通但 token 被拒（401）：配对已失效，需重新扫码配对。 */
    TOKEN_INVALID,
}

/** 一次探活的结果（ping + token 校验合并判定）。 */
object PresenceCheck {
    /**
     * @param pingOk GET /v1/ping 是否成功（免 token，只证明电脑端服务在）
     * @param verifyStatus 带 token GET /v1/settings 的 HTTP 状态码；null=没校验/校验时连不上
     */
    fun judge(pingOk: Boolean, verifyStatus: Int?): SyncState = when {
        !pingOk -> SyncState.OFFLINE
        verifyStatus == 401 || verifyStatus == 403 -> SyncState.TOKEN_INVALID
        verifyStatus != null && verifyStatus in 200..299 -> SyncState.ONLINE
        // ping 通但校验没拿到结论（超时等）：先按在线显示，下一轮周期复查再纠正，
        // 不把「没测准」报成离线吓用户。
        else -> SyncState.ONLINE
    }

    /** 状态变化分类，供界面决定要不要提示/补齐同步。 */
    enum class Transition { NONE, CAME_ONLINE, WENT_OFFLINE, TOKEN_BROKEN }

    fun transition(before: SyncState?, after: SyncState): Transition = when {
        before == after -> Transition.NONE
        after == SyncState.ONLINE && before != null -> Transition.CAME_ONLINE
        after == SyncState.OFFLINE && before == SyncState.ONLINE -> Transition.WENT_OFFLINE
        after == SyncState.TOKEN_INVALID && before != SyncState.TOKEN_INVALID ->
            Transition.TOKEN_BROKEN
        else -> Transition.NONE
    }

    /** 前台周期复查间隔：15 秒一轮（ping 上限 4 台，局域网开销可忽略）。 */
    const val RECHECK_INTERVAL_MS = 15_000L

    fun shouldRecheck(lastCheckedAtMs: Long, nowMs: Long): Boolean =
        lastCheckedAtMs <= 0 || nowMs - lastCheckedAtMs >= RECHECK_INTERVAL_MS
}

/** mDNS 发现到的一台设备（_twinlink._tcp）。 */
data class DiscoveredDevice(val name: String, val host: String, val port: Int)

/**
 * mDNS 发现结果与已配对记录匹配：电脑换了 IP（DHCP 重新分配）时，
 * 靠名字认出是同一台已配对电脑，界面层再用 token 校验新地址、通过才更新记录。
 * 名字对不上或地址没变返回 null（不乱改记录）。
 */
object DiscoveryMatch {
    fun hostUpdateCandidate(
        pairings: List<PairedDesktop>,
        discovered: DiscoveredDevice,
        ownHost: String?,
        ownName: String? = null,
    ): PairedDesktop? {
        if (!Lan.isPrivateOrLoopback(discovered.host)) return null
        if (ownHost != null && discovered.host == ownHost) return null // 自己广播的服务
        // 自己广播的另一网卡地址（热点/VPN 网段，ownHost 对不上）：手机端口 +
        // 本机名字 = 这台手机自己，绝不认成电脑（同一手机不重复出现）
        if (discovered.port == Protocol.PHONE_PORT && ownName != null &&
            PairedDesktops.nameMatches(
                PairedDesktops.normalizeName(discovered.name),
                PairedDesktops.normalizeName(ownName))) return null
        val match = pairings.firstOrNull {
            !PairedDesktops.isGenericName(discovered.name) &&
                PairedDesktops.nameMatches(
                    PairedDesktops.normalizeName(it.desktopName),
                    PairedDesktops.normalizeName(discovered.name))
        } ?: return null
        // 手机自己广播的是 PHONE_PORT：同名也不能认成电脑（除非配对记录本就用该端口）
        if (discovered.port == Protocol.PHONE_PORT &&
            match.desktopPort != Protocol.PHONE_PORT) return null
        // 地址和端口都没变才不用更新；换 IP 或换端口都走 token 校验后跟上
        return if (match.desktopHost == discovered.host &&
            match.desktopPort == discovered.port) null else match
    }

    /** 发现条目的身份键：非泛称按规范化名字，泛称只按地址（不误并不同设备）。 */
    fun identityKey(d: DiscoveredDevice): String =
        if (PairedDesktops.isGenericName(d.name))
            "addr:${PairedDesktops.normalizeHost(d.host)}"
        else "name:${PairedDesktops.normalizeName(d.name)}"

    /**
     * 发现结果去重：同一台电脑/手机多地址（多网卡/mDNS 名与 IP 两条/名字写法
     * 变体/只报型号）只留一条，保留先发现的地址。与已配对列表共用同一套身份
     * 判定（[PairedDesktops.sameIdentity]：同地址、规范化同名、名字↔主机名
     * 交叉、型号后缀），两处口径一致；泛称只按地址去重，不误并不同设备。
     */
    fun dedupeDiscovered(devices: List<DiscoveredDevice>): List<DiscoveredDevice> {
        fun identity(d: DiscoveredDevice) = PairedDesktop("", d.name, d.host, d.port)
        val groups = mutableListOf<MutableList<DiscoveredDevice>>()
        for (d in devices) {
            // 一条可能同时桥接两组（名字像甲组、地址像乙组），须把两组并成一组
            val matching = groups.filter { g ->
                g.any { PairedDesktops.sameIdentity(identity(it), identity(d)) }
            }
            if (matching.isEmpty()) {
                groups.add(mutableListOf(d))
            } else {
                matching.first().add(d)
                matching.drop(1).forEach { other ->
                    matching.first().addAll(other); groups.remove(other)
                }
            }
        }
        return groups.map { it.first() }
    }
}

/**
 * 多设备当前目标（老板定）：发送/同步只作用于「当前电脑」并显示电脑名防误操作；
 * 其他已配对电脑只显示连接状态，断开单台不影响其他台。
 */
object CurrentTarget {
    /** 实际发送/同步的目标列表：只有当前电脑（未配对为空）。 */
    fun targets(pairings: List<PairedDesktop>, currentToken: String?): List<PairedDesktop> =
        PairedDesktops.resolveCurrent(pairings, currentToken)?.let { listOf(it) } ?: emptyList()

    fun sendLabel(current: PairedDesktop?): String =
        if (current == null) "发送到电脑（尚未配对）" else "发送到「${current.desktopName}」"

    fun syncLabel(current: PairedDesktop?): String =
        if (current == null) "同步尚未开通（尚未配对）" else "同步到「${current.desktopName}」"
}

/** 状态卡文案：同步如实显示，投屏明说手机端感知不到。 */
object StatusCardText {
    data class Lines(val title: String, val chip: String, val channels: String, val sub: String)

    fun lines(current: PairedDesktop?, state: SyncState, pairedCount: Int): Lines {
        if (current == null) return Lines(
            title = "未连接电脑",
            chip = "",
            channels = "同步 ○ 未连接，扫码连接电脑后开通",
            sub = "点下方「扫码连接电脑」扫电脑端二维码，通知与剪贴板开始同步",
        )
        val (chip, syncPart) = when (state) {
            SyncState.ONLINE -> "● 已连接" to "同步 ● 已连接"
            SyncState.OFFLINE -> "○ 未连接" to "同步 ○ 未连接"
            SyncState.TOKEN_INVALID -> "○ 配对失效" to "同步 ○ 配对失效，需重新扫码"
            SyncState.UNKNOWN -> "检测中…" to "同步 ◌ 检测中"
        }
        val sub = when (state) {
            // 已连接时头部不重复当前电脑信息，状态条只留一行（简约化）
            SyncState.ONLINE -> ""
            SyncState.OFFLINE ->
                "「${current.desktopName}」暂时连不上，正在自动重新连接；确认同一 Wi-Fi、电脑端 TwinLink 正在运行"
            SyncState.TOKEN_INVALID ->
                "「${current.desktopName}」拒绝了旧配对，下一步：重新扫电脑二维码配对一次，之后免扫"
            SyncState.UNKNOWN -> "正在自动扫描已配对电脑…"
        }
        return Lines(
            title = "当前电脑「${current.desktopName}」",
            chip = chip,
            channels = syncPart,
            sub = sub,
        )
    }

    /** 已配对列表每行的状态文字（同步● + 当前高亮标记）。 */
    fun rowLabel(state: SyncState, isCurrent: Boolean): String {
        val base = when (state) {
            SyncState.ONLINE -> "同步 ● 已连接"
            SyncState.OFFLINE -> "同步 ○ 未连接"
            SyncState.TOKEN_INVALID -> "同步 ○ 配对失效"
            SyncState.UNKNOWN -> "检测中…"
        }
        return if (isCurrent) "$base · 当前" else base
    }
}

/**
 * 人话错误：所有失败提示统一「原因 + 下一步」，不透传英文协议/异常信息。
 */
object ErrorHints {
    enum class Kind { TIMEOUT, REFUSED, UNREACHABLE, TOKEN_INVALID, HTTP, UNKNOWN }

    fun classify(e: Throwable?): Kind = when (e) {
        is SocketTimeoutException -> Kind.TIMEOUT
        is ConnectException -> Kind.REFUSED
        is NoRouteToHostException, is UnknownHostException -> Kind.UNREACHABLE
        is IOException -> Kind.UNREACHABLE
        else -> Kind.UNKNOWN
    }

    /** 连不上电脑时的提示（[desktopName] 为空时用「电脑」）。 */
    fun unreachable(desktopName: String?, kind: Kind): String {
        val name = desktopName?.takeIf { it.isNotBlank() }?.let { "「$it」" } ?: "电脑"
        val reason = when (kind) {
            Kind.TIMEOUT -> "连接$name 超时，电脑可能休眠了或不在同一网络"
            Kind.REFUSED -> "$name 在线但 TwinLink 服务没开（连接被拒绝）"
            Kind.UNREACHABLE -> "找不到$name，可能不在同一 Wi-Fi，或手机/电脑开着 VPN/代理（TUN）拦截了局域网"
            Kind.TOKEN_INVALID -> "$name 拒绝了旧配对，配对可能已失效"
            Kind.HTTP, Kind.UNKNOWN -> "连接$name 失败"
        }
        val next = when (kind) {
            Kind.TOKEN_INVALID -> "下一步：重新扫电脑二维码配对一次，之后免扫。"
            Kind.UNREACHABLE -> "下一步：确认手机与电脑同一 Wi-Fi；手机开着代理/VPN 的，在它里面打开「允许局域网连接」或把 TwinLink 设为不走代理；电脑开着 TUN 的，去电脑 TwinLink「连接诊断」按提示加局域网直连规则（不用关 TUN）。改完 App 会自动重试。"
            else -> "下一步：确认手机与电脑同一 Wi-Fi（或已连手机热点）、电脑端 TwinLink 正在运行，App 会自动重试。"
        }
        return "$reason。$next"
    }

    fun httpError(desktopName: String?, status: Int, errorCode: String?): String {
        val name = desktopName?.takeIf { it.isNotBlank() }?.let { "「$it」" } ?: "电脑"
        return when {
            status == 401 || errorCode == "unauthorized" ->
                "$name 拒绝了旧配对，配对可能已失效。下一步：重新扫电脑二维码配对一次，之后免扫。"
            status == 403 && errorCode == "forbidden_non_lan" ->
                "$name 认为手机不在同一局域网，多半是手机 VPN/代理把局域网绕走了。下一步：在手机代理/VPN 里打开「允许局域网连接」，或把 TwinLink 设为不走代理（不用关 VPN）；确认与电脑同一 Wi-Fi 后重试。"
            status == 413 || errorCode == "too_large" ->
                "内容太大了，$name 收不下。下一步：换个小一点的文件再发。"
            status >= 500 ->
                "$name 那边出错了。下一步：等几秒重试，还不行就重启电脑端 TwinLink。"
            else -> "$name 没接受这次请求（状态 $status）。下一步：稍后重试，或重新扫码配对。"
        }
    }

    /** 批量发送进度文案：发图片/发文件多选后逐个发送。 */
    fun batchProgress(done: Int, total: Int, currentName: String?): String =
        if (currentName.isNullOrBlank()) "正在发送 $done/$total…"
        else "正在发送 $done/$total：「$currentName」"

    fun batchReceipt(ok: Int, total: Int, desktopName: String?, queued: Boolean): String {
        val name = desktopName?.takeIf { it.isNotBlank() }?.let { "「$it」" } ?: "电脑"
        return when {
            total == 0 -> "没有选中内容"
            ok == total -> "$name 已收到全部 $total 个"
            ok > 0 -> "$name 已收到 $ok/$total 个，其余没发出去${if (queued) "，已暂存，电脑上线后自动重发" else ""}"
            queued -> "一个都没发出去，已暂存 $total 个，电脑上线后自动重发。下一步：确认同一 Wi-Fi、电脑端 TwinLink 正在运行。"
            else -> "一个都没发出去。下一步：确认同一 Wi-Fi、电脑端 TwinLink 正在运行后重试。"
        }
    }
}
