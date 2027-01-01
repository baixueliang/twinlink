import CoreGraphics
import Foundation

// 纯逻辑：命令拼接、adb 输出解析、代理列表合并等无副作用函数。
// 从 PhoneLink.swift / Features.swift 抽出，只依赖 Foundation，
// 可用 macos/tests/PureLogicTests.swift 单独编译测试（见 macos/tests/run-tests.sh）。
// 改这里的行为时同步更新测试；与 Windows/Web 的 src/lib/adb.ts 保持口径一致。

// MARK: - 二维码（Android 无线调试配对格式 WIFI:T:ADB;S:服务名;P:配对码;;）

func qrPayload(service: String, code: String) -> String {
    "WIFI:T:ADB;S:\(service);P:\(code);;"
}

// MARK: - 手机端 shell 路径引用

/// 转义单引号本身（' -> '\''），配合外层单引号包裹使用。
func escapeSingleQuotes(_ text: String) -> String {
    text.replacingOccurrences(of: "'", with: "'\\''")
}

/// 单引号引用手机端 shell 路径（处理空格与单引号本身）。
func shellQuoted(_ path: String) -> String {
    "'\(escapeSingleQuotes(path))'"
}

/// 批量取目录条目信息：每行 `类型|mtime|大小|完整路径`。
/// 目录必须引用：含空格的目录不引用时 for 循环会把路径拆开、stat 全失败。
func statScript(dir: String) -> String {
    "for f in \(shellQuoted(dir))/*; do [ -e \"$f\" ] && stat -c '%F|%Y|%s|%n' \"$f\"; done"
}

struct StatEntry {
    var kind: String
    var mtime: Double?
    var size: Int64
    var path: String
}

/// 解析 statScript 的输出；坏行跳过，路径里的竖线保留（只切前三个分隔符）。
func parseStatOutput(_ out: String) -> [StatEntry] {
    var entries: [StatEntry] = []
    for line in out.split(separator: "\n") {
        let parts = String(line).split(separator: "|", maxSplits: 3).map(String.init)
        guard parts.count == 4 else { continue }
        entries.append(StatEntry(
            kind: parts[0],
            mtime: Double(parts[1]),
            size: Int64(parts[2]) ?? 0,
            path: parts[3]))
    }
    return entries
}

/// 相册只收的图片/视频扩展名（小写比较）。
func isAlbumMediaFile(name: String) -> Bool {
    let ext = (name as NSString).pathExtension.lowercased()
    return ["jpg", "jpeg", "png", "heic", "webp", "mp4", "mov"].contains(ext)
}

// MARK: - scrcpy 投屏参数

/// 拼接 scrcpy 参数。画质三档与 Windows/Web 版保持一致；
/// recordPath 非空时同时录屏（含声音，MP4）。
func twinLinkMirrorArgs(serial: String, quality: String, stayAwake: Bool,
                screenOff: Bool, clipboardSync: Bool,
                recordPath: String?,
                windowTitle: String = "手机投屏") -> [String] {
    var args = ["-s", serial, "--window-title", windowTitle]
    switch quality {
    case "流畅": args += ["--max-size", "1024", "--video-bit-rate", "2M", "--max-fps", "30"]
    case "清晰": args += ["--max-size", "1920", "--video-bit-rate", "16M", "--max-fps", "60"]
    default: args += ["--max-size", "1440", "--video-bit-rate", "8M", "--max-fps", "60"]
    }
    if stayAwake { args.append("--stay-awake") }
    if screenOff { args.append("--turn-screen-off") }
    if !clipboardSync { args.append("--no-clipboard-autosync") }
    if let recordPath = recordPath { args += ["--record", recordPath] }
    return args
}

/// 录屏文件名：手机录屏-20261230-213000.mp4（本地时间）。
func recordFileName(date: Date) -> String {
    let fmt = DateFormatter()
    fmt.dateFormat = "yyyyMMdd-HHmmss"
    return "手机录屏-\(fmt.string(from: date)).mp4"
}

// MARK: - adb 输出解析

/// 解析 `adb devices -l`：取第一台 device 状态的设备（serial 可能含空格，
/// 以 "\tdevice" / " device " 为界截取），并报告是否存在 unauthorized 设备。
/// offline 设备不单独报告（与无设备一样 serial 为 nil）。
func parseDevicesOutput(_ out: String) -> (serial: String?, model: String, unauthorized: Bool) {
    var serial: String? = nil
    var model = ""
    var unauth = false
    for line in out.split(separator: "\n") {
        let s = String(line)
        if s.hasPrefix("List of") || s.hasPrefix("*") { continue }
        if s.range(of: " unauthorized") != nil || s.range(of: "\tunauthorized") != nil {
            unauth = true
            continue
        }
        var found: String? = nil
        if let r = s.range(of: "\tdevice") { found = String(s[..<r.lowerBound]) }
        else if let r = s.range(of: " device ") { found = String(s[..<r.lowerBound]) }
        if let f = found, serial == nil {
            serial = f.trimmingCharacters(in: .whitespaces)
            if let r = s.range(of: "model:") {
                model = String(s[r.upperBound...].split(separator: " ").first ?? "")
            }
        }
    }
    return (serial, model, unauth)
}

/// 诊断用：devices 输出里是否有已连接设备 / 未授权设备。
func devicePresence(in out: String) -> (hasDevice: Bool, hasUnauthorized: Bool) {
    (out.contains(" device ") || out.contains("\tdevice"),
     out.contains("unauthorized"))
}

/// 序列号是否为无线连接（IP:端口或 mDNS 名），决定连接方式文案。
func connectionTypeName(forSerial serial: String) -> String {
    (serial.contains("_tcp") || serial.contains(":")) ? "Wi-Fi" : "USB"
}

/// adb pair 是否成功（退出码与文案双判）。
func pairSucceeded(rc: Int32, out: String) -> Bool {
    rc == 0 && out.lowercased().contains("success")
}


/// 解析 `adb mdns services` 输出，取指定服务类型（及可选服务名）的地址列表。
/// 关键：配对地址只能这样拿，绝不能先 NWConnection 真连 pairing 端口探地址——
/// pairing 服务是一次性握手，探测连接会把它吃掉，随后 adb pair 报
/// protocol fault (couldn't read status message)（2026-12-31 真机坑）。
func adbMdnsAddresses(from out: String, serviceType: String, serviceName: String? = nil) -> [String] {
    var addrs: [String] = []
    for line in out.split(separator: "\n") {
        let cols = line.split(separator: "\t").map { $0.trimmingCharacters(in: .whitespaces) }
        guard cols.count >= 3, cols[1] == serviceType else { continue }
        if let want = serviceName, cols[0] != want && !cols[0].hasPrefix(want) { continue }
        if !addrs.contains(cols[2]) { addrs.append(cols[2]) }
    }
    return addrs
}

// MARK: - 自动重连（mDNS 当前地址优先，旧地址兜底）

/// 配对失效提示（四端统一文案）：mDNS 能看到手机、却多次连不上时用，
/// 明说要重新扫码一次、之后免扫，不只报「连接失败」。
let pairingExpiredHintText =
    "配对已失效，点手机原生扫码重新配对一次，之后免扫"

/// 同步配对记录丢失、但发现列表里有手机时的一键恢复提示。
let syncPairingLostHintText =
    "同步配对记录不在了：点下面「连接」，在手机上点允许确认即可恢复同步，不用扫码。"

/// 自动重连退避（秒）：5/10/20/30/60/120 循环封顶，不再试满次数就放弃——
/// 手机晚开机/晚连 Wi-Fi 时也要能自己连上。
func reconnectBackoffSeconds(attempt: Int) -> Double {
    let steps: [Double] = [5, 10, 20, 30, 60, 120] // 长时间连不上降频，不放弃但不刷日志/不 hammer 旧端口
    let n = max(1, attempt)
    return steps[min(n - 1, steps.count - 1)]
}

/// 自动重连候选地址：mDNS 当前广播的连接地址优先（无线调试端口会
/// 轮换，上次的旧端口多半已失效），lastSerial 只作兜底；去重保序。
/// lastSerial 是 mDNS 名/USB 序列号时不拿来 adb connect（靠发现）。
func reconnectCandidates(mdnsAddresses: [String],
                         lastSerial: String?) -> [String] {
    var out: [String] = []
    for addr in mdnsAddresses where !addr.isEmpty && !out.contains(addr) {
        out.append(addr)
    }
    // lastSerial 是 mDNS 名时不拿来 connect：adb 解析不了服务名
    // 还会挂死（真机坑）；候选为空会触发 adb server 恢复重查 mDNS。
    if let last = lastSerial, last.contains(":"),
       !last.contains("_tcp"), !out.contains(last) {
        out.append(last)
    }
    return out
}

/// 是否该自动重连：没连上、用户没手动断开、且有历史（连过/配过）才
/// 主动连——没历史时不乱连附近陌生手机，等用户扫码/点连接。
func shouldAutoReconnect(connected: Bool, manualDisconnect: Bool,
                         hasHistory: Bool) -> Bool {
    !connected && !manualDisconnect && hasHistory
}

/// 配对失效判定：mDNS 看得到手机，但对当前广播地址连续 connect
/// 失败 ≥3 次——多半是无线调试配对凭据失效（安卓安全机制，无法
/// 绕过），该提示重新扫码而不是无限重试装没事。
/// 例外（2026-12-31 真机）：Connection refused / No route to host /
/// Host is down 是无线调试监听没开或网络不通（mDNS 还留着旧广播），
/// 不是配对失效——这时喊人扫码是误诊，该提示先开无线调试。
func pairingExpiredSuspected(mdnsSeen: Bool,
                             consecutiveMdnsFailures: Int,
                             lastFailureText: String = "") -> Bool {
    guard mdnsSeen && consecutiveMdnsFailures >= 3 else { return false }
    let lower = lastFailureText.lowercased()
    let networkMarkers = ["connection refused", "no route to host",
                          "host is down", "timed out", "timeout",
                          "network is unreachable", "operation timed out"]
    if networkMarkers.contains(where: { lower.contains($0) }) {
        return false
    }
    return true
}

/// 同一地址 connect 失败后的冷却：冷却内不重复试（防浏览器/轮询
/// 高频刷同一地址），冷却过后必须能重试（旧版失败后永不重试是 bug）。
let connectAttemptCooldownSeconds: Double = 12
func connectAttemptOnCooldown(lastAttemptAt: Double?, now: Double,
                              cooldown: Double = connectAttemptCooldownSeconds)
    -> Bool {
    guard let last = lastAttemptAt else { return false }
    return now - last < cooldown
}

/// 地址能不能拿来 adb connect：链路本地 IPv6（fe80::）没带网卡
/// 作用域必报 No route to host，过滤掉只试 IPv4/全局 IPv6。
func isUsableConnectAddress(_ addr: String) -> Bool {
    !addr.lowercased().contains("fe80:")
}

/// 解析 `dns-sd -B _adb-tls-connect._tcp` 的实例名列表。
func parseDnsSdBrowseInstances(_ out: String) -> [String] {
    var names: [String] = []
    for line in out.split(separator: "\n") {
        guard line.contains("_adb-tls-connect._tcp.") else { continue }
        let cols = line.split(separator: " ").map(String.init)
        if let last = cols.last, last.hasPrefix("adb-"),
           !names.contains(last) {
            names.append(last)
        }
    }
    return names
}

/// 解析 `dns-sd -L <实例> _adb-tls-connect._tcp` 的 host:port
/// （形如 can be reached at Android.local.:40553）。
func parseDnsSdLookup(_ out: String) -> (host: String, port: Int)? {
    for line in out.split(separator: "\n")
    where line.contains("can be reached at") {
        let tail = line.split(separator: " ").map(String.init)
        guard let token = tail.first(where: { $0.contains(".:") || $0.contains(":") && $0.contains(".") }),
              let idx = token.lastIndex(of: ":"),
              let port = Int(token[token.index(after: idx)...]
                  .trimmingCharacters(in: CharacterSet(charactersIn: ".")))
        else { continue }
        var host = String(token[..<idx])
        if host.hasSuffix(".") { host = String(host.dropLast()) }
        return (host, port)
    }
    return nil
}

/// 解析 `dns-sd -G v4 <host>` 的 IPv4。
func parseDnsSdAddress(_ out: String) -> String? {
    for line in out.split(separator: "\n") {
        for token in line.split(separator: " ") {
            let parts = token.split(separator: ".")
            if parts.count == 4,
               parts.allSatisfy({ Int($0) != nil }) {
                return String(token)
            }
        }
    }
    return nil
}

/// 投屏滚轮注入缩放：scrcpy 协议 scroll 值域 [-1,1]。
/// 触控板两指滑动是精确增量（点），一次滑动几十个事件、每事件
/// 可达几十点；旧映射 /40 每事件就接近满格，一滑切 2 屏
/// （2026-12-31 老板真机反馈）。精确增量改 /160 并钳 ±0.25，
/// 惯性阶段再减半；鼠标滚轮（非精确，格为单位）每格 0.1。
func mirrorScrollValue(delta: Double, precise: Bool,
                       momentum: Bool = false) -> Double {
    let raw = precise ? delta / (momentum ? 320 : 160) : delta * 0.1
    return min(max(raw, -0.25), 0.25)
}

/// 录屏收尾判定：0 样本（静止画面没新帧）或文件为空/过小，
/// 一律算失败并删文件，绝不留 0 字节 MP4 还报录好
/// （2026-12-31 复测：旧代码无样本计数，静止画面收尾留空文件）。
/// 返回 nil 表示成功，非 nil 为人话失败原因。
func recordFinishFailure(samples: Int, fileSize: Int64,
                         writerCompleted: Bool) -> String? {
    if samples <= 0 {
        return "没录到帧，已删空文件。动一下手机画面再录一次。"
    }
    if !writerCompleted { return "录屏收尾失败，已删残缺文件，请重试。" }
    if fileSize <= 0 { return "录屏文件是空的，已删除，请重试。" }
    return nil
}

/// scrcpy audio socket 首 4 字节 codec id → 状态：0=禁用
/// （安卓 <11 自动禁用）、1=采集失败（如安卓 11 未解锁亮屏）、
/// 其余为编码名。禁用/失败时 server 不再发音频包，画面照常。
func mirrorAudioCodecName(_ id: UInt32) -> String {
    switch id {
    case 0: return "disabled"
    case 1: return "error"
    case 0x6f70_7573: return "opus"
    case 0x0061_6163: return "aac"
    case 0x0072_6177: return "raw"
    default: return "unknown"
    }
}

/// 音频低延迟丢包判定：已排程未播时长超 0.6 秒就丢新包，
/// 宁可跳一小段，不越播越晚（与 Win/网页端同口径）。
func mirrorAudioShouldDrop(queuedSeconds: Double) -> Bool {
    queuedSeconds > 0.6
}

/// adb connect 是否成功（「failed to connect」不含 connected，别误判）。
func adbConnectSucceeded(_ out: String) -> Bool {
    let lower = out.lowercased()
    return lower.contains("connected to")
        || lower.contains("already connected")
}

/// adb pair 失败文案人话化，不透传英文协议错误。
func pairFailureText(_ out: String) -> String {
    humanErrorText(out, context: .pair)
}

/// 解析 `dumpsys battery` 的 level。
func batteryLevel(from out: String) -> Int? {
    for line in out.split(separator: "\n") {
        let s = String(line).trimmingCharacters(in: .whitespaces)
        if s.hasPrefix("level:"),
           let value = Int(s.dropFirst(6).trimmingCharacters(in: .whitespaces)) {
            return value
        }
    }
    return nil
}

/// 解析 `df -k /sdcard`，返回已用/总容量 GB。
func dfGB(from out: String) -> (usedGB: Double, totalGB: Double)? {
    let lines = out.split(separator: "\n")
    guard lines.count >= 2 else { return nil }
    let cols = lines[1].split(separator: " ").map(String.init)
    guard cols.count >= 4, let total = Double(cols[1]), let used = Double(cols[2]),
          total > 0 else { return nil }
    return (used / 1024 / 1024, total / 1024 / 1024)
}

/// 应用显示名：已知包名用中文名，其余取包名最后一段首字母大写。
func displayName(forPackage pkg: String, knownNames: [String: String]) -> String {
    if let name = knownNames[pkg] { return name }
    let last = pkg.split(separator: ".").last.map(String.init) ?? pkg
    return last.prefix(1).uppercased() + last.dropFirst()
}

// MARK: - 系统代理（networksetup 输出解析与绕过列表合并）

/// 解析 `networksetup -getwebproxy/-getsocksfirewallproxy` 输出。
func parseProxyOutput(_ out: String) -> (enabled: Bool, address: String) {
    var enabled = false, server = "", port = ""
    for line in out.split(separator: "\n") {
        let s = String(line)
        if s.hasPrefix("Enabled:") { enabled = s.contains("Yes") }
        if s.hasPrefix("Server:") { server = s.dropFirst(7).trimmingCharacters(in: .whitespaces) }
        if s.hasPrefix("Port:") { port = s.dropFirst(5).trimmingCharacters(in: .whitespaces) }
    }
    return (enabled, server.isEmpty ? "" : "\(server):\(port)")
}

/// 解析 `networksetup -getproxybypassdomains` 输出（无条目时是英文提示句）。
func parseBypassList(_ out: String) -> [String] {
    out.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }
        .filter { !$0.isEmpty && !$0.contains("aren't any") }
}

/// 绕过列表还缺哪些必需项（保持 required 顺序）。
func missingBypass(list: [String], required: [String]) -> [String] {
    required.filter { !list.contains($0) }
}

/// 把必需项合并进现有绕过列表：保留已有条目与顺序，缺的依次追加。
func mergeBypass(existing: [String], required: [String]) -> [String] {
    var merged = existing
    for item in required where !merged.contains(item) { merged.append(item) }
    return merged
}

// MARK: - Agent 接入文案（本地协议，见 docs/agent-protocol.md）

/// Agent 协议 API 地址（独立服务 127.0.0.1:49323，避开伴侣通道 49321/49322）。
let AGENT_API_ADDRESS = "http://127.0.0.1:49323/agent/v1"

/// skill 的 GitHub 地址（占位：仓库公开后即为正式地址）。
let TWINLINK_SKILL_URL =
    "https://github.com/baixueliang/twinlink-skill/blob/main/skills/twinlink/SKILL.md"

/// 一句标准话：复制发给 Agent，它自己装 skill、确认手机在线再汇报能做什么。
/// skillPath 参数保留兼容旧调用，文案统一用 GitHub 链接（小白不用找本地文件）。
func agentSkillSentence(skillPath: String?) -> String {
    _ = skillPath
    return "请用 TwinLink 操作我的手机，先按这个链接装 skill 并确认手机在线，"
        + "然后告诉我你能做什么：\(TWINLINK_SKILL_URL)"
}

/// MCP 配置 JSON（Claude Code / Cursor 等 mcpServers 格式）。
func agentMcpConfig(agentDir: String?) -> String {
    let mcpPath = agentDir.map { "\($0)/mcp.mjs" } ?? "<TwinLink目录>/agent/mcp.mjs"
    return """
    {
      "mcpServers": {
        "twinlink": {
          "command": "node",
          "args": ["\(mcpPath)"]
        }
      }
    }
    """
}

/// CLI 用法示例（给 Agent 直接照抄执行）。
func agentCliExamples(agentDir: String?) -> String {
    let cli = agentDir.map { "node \($0)/twinlink.mjs" } ?? "node <TwinLink目录>/agent/twinlink.mjs"
    return """
    # TwinLink CLI 操作手机（无服务时自动拉起，--json 给程序读）
    \(cli) device-info --json        # 先查连接
    \(cli) screenshot --json         # 截图看画面（base64）
    \(cli) open 微信                 # 打开应用
    \(cli) tap 500 800               # 点击（拟人化偏移+停顿）
    \(cli) swipe 500 1600 500 600    # 上滑
    \(cli) input 你好                # 输入文本
    \(cli) key back                  # 返回
    # 危险操作（支付/删除/发布/覆盖）会要求确认：先问用户，点头后加 --confirm
    """
}

/// HTTP API 接入说明（地址+token+端点）。
func agentHttpExamples(token: String) -> String {
    """
    TwinLink Agent API：\(AGENT_API_ADDRESS)
    鉴权头：Authorization: Bearer \(token)
    GET  /device-info    先查连接/型号/屏幕
    POST /screenshot     {} -> PNG base64（每步截图确认）
    POST /tap            {"x":500,"y":800}
    POST /swipe          {"x1":500,"y1":1600,"x2":500,"y2":600}
    POST /input          {"text":"你好"}
    POST /key            {"key":"back"}
    POST /open-app       {"name":"微信"}
    拟人化默认开不要关；危险操作返回 409，先向用户确认再带 confirm:true 重发。
    """
}

// MARK: - 同步设置（协议 /v1/settings，四端统一字段）

/// 同步设置：默认全开、通知模式 all。字段名与协议 JSON 一一对应。
struct TwinSettings: Codable, Equatable {
    var clipboardDesktopToPhone: Bool = true
    var clipboardPhoneToDesktop: Bool = true
    var notificationSync: Bool = true
    /// "all" | "code" | "important"
    var notificationMode: String = "all"
    var importantApps: [String] = ["com.tencent.mm", "com.eg.android.AlipayGphone",
        "com.android.mms", "com.google.android.apps.messaging", "com.tencent.mobileqq",
        "com.tencent.wework", "com.alibaba.android.rimet", "com.ss.android.lark"]
    /// 白名单模式下白名单外验证码是否仍放行（默认 true，与安卓/Win/Web 一致）。
    var verificationCodeAlways: Bool = true

    static let validModes = ["all", "code", "important"]

    func jsonData() -> Data {
        (try? JSONEncoder().encode(self)) ?? Data("{}".utf8)
    }

    /// 从完整 JSON 解析；缺字段用默认值，非法 mode 回退 all。
    static func from(jsonData data: Data) -> TwinSettings? {
        guard let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        else { return nil }
        return TwinSettings().merging(partial: obj)
    }

    /// 合并部分字段（POST /v1/settings 只传改动的字段）；未知字段忽略，
    /// 类型不对的字段忽略（不把好设置冲掉）。
    func merging(partial obj: [String: Any]) -> TwinSettings {
        var s = self
        if let v = obj["clipboardDesktopToPhone"] as? Bool { s.clipboardDesktopToPhone = v }
        if let v = obj["clipboardPhoneToDesktop"] as? Bool { s.clipboardPhoneToDesktop = v }
        if let v = obj["notificationSync"] as? Bool { s.notificationSync = v }
        if let v = obj["notificationMode"] as? String, TwinSettings.validModes.contains(v) {
            s.notificationMode = v
        }
        if let v = obj["verificationCodeAlways"] as? Bool { s.verificationCodeAlways = v }
        if let v = obj["importantApps"] as? [String] {
            s.importantApps = parseImportantApps(v.joined(separator: ","))
        }
        return s
    }

    func merging(partialJSON data: Data) -> TwinSettings? {
        guard let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        else { return nil }
        return merging(partial: obj)
    }

    /// 这条手机通知要不要在电脑上弹。
    /// code 模式只弹验证码；important 模式只弹重要应用（验证码也算，
    /// 免得银行短信不在名单里被吞）。
    func shouldShowNotification(packageName: String, isVerificationCode: Bool) -> Bool {
        guard notificationSync else { return false }
        switch notificationMode {
        case "code": return isVerificationCode
        case "important": return importantApps.contains(packageName)
            || (verificationCodeAlways && isVerificationCode)
        default: return true
        }
    }
}

/// 重要应用包名文本（逗号/中文逗号/换行分隔）→ 去重保序列表。
func parseImportantApps(_ text: String) -> [String] {
    var seen = Set<String>()
    var out: [String] = []
    for part in text.split(whereSeparator: { ",，\n;； ".contains($0) }) {
        let pkg = part.trimmingCharacters(in: .whitespaces)
        if !pkg.isEmpty && !seen.contains(pkg) {
            seen.insert(pkg)
            out.append(pkg)
        }
    }
    return out
}

// MARK: - 多设备配对记录（上限 4 台）

struct PairedPhone: Codable, Equatable, Identifiable {
    var token: String
    var phoneHost: String
    var phonePort: Int
    var phoneName: String
    var id: String { "\(phoneHost):\(phonePort)" }
}

/// 插入/更新一台配对手机：同 host 视为同一台（换 token/名字），
/// 新的排最前，超过上限砍掉最旧的。
func upsertPairedPhone(_ list: [PairedPhone], _ phone: PairedPhone,
                       cap: Int = 4) -> [PairedPhone] {
    var out = list.filter { $0.phoneHost != phone.phoneHost }
    out.insert(phone, at: 0)
    return Array(out.prefix(max(cap, 0)))
}

/// 解析 `adb devices -l` 的全部在线设备（多设备列表用）。
func parseAllDevicesOutput(_ out: String) -> [(serial: String, model: String)] {
    var devices: [(serial: String, model: String)] = []
    for line in out.split(separator: "\n") {
        let s = String(line)
        if s.hasPrefix("List of") || s.hasPrefix("*") { continue }
        var found: String? = nil
        if let r = s.range(of: "\tdevice") { found = String(s[..<r.lowerBound]) }
        else if let r = s.range(of: " device ") { found = String(s[..<r.lowerBound]) }
        guard let serial = found?.trimmingCharacters(in: .whitespaces),
              !serial.isEmpty,
              !devices.contains(where: { $0.serial == serial }) else { continue }
        var model = ""
        if let r = s.range(of: "model:") {
            model = String(s[r.upperBound...].split(separator: " ").first ?? "")
        }
        devices.append((serial: serial, model: model))
    }
    return devices
}

// MARK: - 自动发现连接（POST /v1/connect-request）

enum ConnectOutcome: Equatable {
    case paired(token: String, phoneName: String, phonePort: Int)
    case rejected
    case timedOut
    case failed(String)
}

func connectRequestBody(desktopName: String, desktopHost: String,
                        desktopPort: Int) -> Data {
    let obj: [String: Any] = ["desktopName": desktopName,
                              "desktopHost": desktopHost,
                              "desktopPort": desktopPort]
    return (try? JSONSerialization.data(withJSONObject: obj)) ?? Data("{}".utf8)
}

/// 判定 connect-request 响应：200 带 token / 403 rejected / 408 超时。
func connectOutcome(status: Int, data: Data) -> ConnectOutcome {
    switch status {
    case 200:
        guard let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let token = obj["token"] as? String, !token.isEmpty else {
            return .failed("手机回应了但没给配对钥匙。下一步：再点一次连接，手机上点允许。")
        }
        return .paired(token: token,
                       phoneName: obj["phoneName"] as? String ?? "手机",
                       phonePort: obj["phonePort"] as? Int ?? 49322)
    case 403: return .rejected
    case 408: return .timedOut
    default: return .failed(humanErrorText("HTTP \(status)", context: .connect))
    }
}

/// 是否私网/回环/链路本地地址（receiver 拒绝非局域网来源用）。
func isPrivateLANHost(_ host: String) -> Bool {
    let h = host.trimmingCharacters(in: .whitespaces).lowercased()
    if h == "localhost" || h == "::1" { return true }
    if h.hasPrefix("fe80:") || h.hasPrefix("fc") && h.contains(":")
        || h.hasPrefix("fd") && h.contains(":") { return true }
    let parts = h.split(separator: ".").map { Int($0) }
    guard parts.count == 4, parts.allSatisfy({ $0 != nil && (0...255).contains($0!) })
    else { return false }
    let a = parts[0]!, b = parts[1]!
    if a == 10 || a == 127 { return true }
    if a == 172 && (16...31).contains(b) { return true }
    if a == 192 && b == 168 { return true }
    if a == 169 && b == 254 { return true }
    if a == 100 && (64...127).contains(b) { return true }
    return false
}

// MARK: - 内嵌 receiver 的 HTTP 请求解析（纯函数，可测）

struct HTTPRequestHead {
    var method: String
    var path: String
    var headers: [String: String]  // 键小写
    var contentLength: Int
    var headerByteCount: Int       // 头部（含 \r\n\r\n）字节数
}

/// 解析请求头；数据不完整（还没收到 \r\n\r\n）返回 nil。
func parseHTTPRequestHead(_ data: Data) -> HTTPRequestHead? {
    let sep = Data("\r\n\r\n".utf8)
    guard let range = data.range(of: sep) else { return nil }
    let headData = data[..<range.lowerBound]
    guard let head = String(data: headData, encoding: .utf8) else { return nil }
    let lines = head.split(separator: "\r\n", omittingEmptySubsequences: false)
    guard let first = lines.first else { return nil }
    let parts = first.split(separator: " ")
    guard parts.count >= 2 else { return nil }
    var headers: [String: String] = [:]
    for line in lines.dropFirst() {
        guard let colon = line.firstIndex(of: ":") else { continue }
        let key = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
        let value = line[line.index(after: colon)...]
            .trimmingCharacters(in: .whitespaces)
        headers[key] = value
    }
    return HTTPRequestHead(
        method: String(parts[0]).uppercased(),
        path: String(parts[1]),
        headers: headers,
        contentLength: Int(headers["content-length"] ?? "") ?? 0,
        headerByteCount: range.upperBound)
}

/// 请求是否收齐（头 + content-length 字节的体）。
func httpRequestComplete(_ data: Data) -> HTTPRequestHead? {
    guard let head = parseHTTPRequestHead(data) else { return nil }
    return data.count >= head.headerByteCount + head.contentLength ? head : nil
}

/// Authorization: Bearer <token> 提取。
func bearerToken(from headers: [String: String]) -> String {
    guard let auth = headers["authorization"],
          auth.lowercased().hasPrefix("bearer ") else { return "" }
    return String(auth.dropFirst(7)).trimmingCharacters(in: .whitespaces)
}

/// 接收文件的文件名清洗（防路径穿越，与 receiver.py 口径一致）。
func sanitizeReceiverFilename(_ raw: String) -> String {
    let base = raw.replacingOccurrences(of: "\\", with: "/")
        .split(separator: "/").last.map(String.init) ?? ""
    var cleaned = ""
    for ch in base {
        if ch.unicodeScalars.contains(where: { $0.value < 0x20 })
            || "<>:\"|?*".contains(ch) {
            cleaned.append("_")
        } else {
            cleaned.append(ch)
        }
    }
    cleaned = cleaned.trimmingCharacters(in: CharacterSet(charactersIn: ". "))
    if cleaned.isEmpty { cleaned = "未命名文件" }
    return String(cleaned.prefix(180))
}

// MARK: - 传图/传文件完整性校验（第五批：1661.jpg 0 字节空文件）
// 规矩：传完必须核大小（期望 >0 且实际 == 期望）才算成功；核不
// 过自动重试一次，再不过删掉落下的空/残文件并如实提示，绝不把
// 0 字节文件当成功留着（相册缩略图缓存 0 字节还会永久挡住重拉）。

/// 传输大小是否完整：期望必须 >0，实际必须与期望相等。
func transferSizeMatches(expected: Int64, actual: Int64?) -> Bool {
    expected > 0 && actual == expected
}

/// 解析手机端 `stat -c %s <path>` 输出的文件大小；查不到返回 nil。
func parseRemoteFileSize(_ out: String) -> Int64? {
    for line in out.split(separator: "\n") {
        let t = line.trimmingCharacters(in: .whitespaces)
        if let v = Int64(t) { return v }
    }
    return nil
}

/// 传输总尝试次数（首次 + 自动重试一次）。
let transferMaxAttempts = 2

/// 第 attempt 次（从 1 数）失败后是否还自动重试。
func shouldRetryTransfer(afterAttempt attempt: Int) -> Bool {
    attempt >= 1 && attempt < transferMaxAttempts
}

/// 上传响应大小核对：响应带 size 时必须与发出字节数相等；
/// 没带 size（旧版手机 App）只能按状态码算，不假装核过。
func uploadResponseSizeOK(sentBytes: Int, responseSize: Int?) -> Bool {
    guard sentBytes > 0 else { return false }
    guard let responseSize else { return true }
    return responseSize == sentBytes
}

// MARK: - 手机 App（companion）自动检测：配对/连接后查装没装
//
// 扫码配对（无线调试）只通投屏通道，不会自动装手机 App；同步通道
// 要 companion。配对成功/新连上一台时自动 pm 查一次：没装弹提示
// 一键推送随包 APK（安装前用户确认），装好/已装引导补同步
// （App 扫码配对）。同一台只提示一次（按身份键去重，双通道别名
// 任一键命中都算提示过），查不到结果不弹（不拿未知吓用户）。

/// 手机 App 包名。
let COMPANION_PACKAGE = "com.twinlink.companion"

/// 解析 `pm list packages com.twinlink.companion` 输出：有整行
/// package:<包名> 才算装了（空输出/报错文本都算没查到装）。
func companionPackageInstalled(fromPmList out: String) -> Bool {
    out.split(separator: "\n").contains {
        $0.trimmingCharacters(in: .whitespaces)
            == "package:\(COMPANION_PACKAGE)"
    }
}

/// 一台手机的提示去重键（双通道各出一个键，任一命中算提示过）：
/// mDNS 用硬件标识本体，IP 通道用 host，裸 serial 用 serial 本身。
func companionPromptKeys(serials: [String], host: String) -> [String] {
    var keys: [String] = []
    for serial in serials {
        if let hw = mdnsHardwareID(serial) {
            keys.append("hw:\(hw)")
            if let dash = hw.lastIndex(of: "-") {
                keys.append("hw:\(hw[..<dash])")
            }
        } else if adbSerialKind(serial) == .ipPort {
            keys.append("host:\(serialHostPart(serial))")
        } else if !serial.isEmpty {
            keys.append("serial:\(serial)")
        }
    }
    if !host.isEmpty { keys.append("host:\(host)") }
    return Array(Set(keys)).sorted()
}

/// 自动检测后的动作：不打扰 / 弹一键安装提示 / 已装引导补同步。
enum CompanionCheckAction: Equatable {
    case none, promptInstall, guideSync
}

/// installed 为 nil 表示没查到结果（adb 失败），不弹提示；
/// 同步已配对说明 App 已装且配好，不打扰；已提示过的台不重复弹。
func companionCheckAction(installed: Bool?, syncPaired: Bool,
                          alreadyPrompted: Bool) -> CompanionCheckAction {
    guard let installed, !syncPaired, !alreadyPrompted else { return .none }
    return installed ? .guideSync : .promptInstall
}

// MARK: - 伴侣配对：电脑显示二维码，手机扫码连电脑（POST /v1/pair）
// 协议：二维码 JSON {"app":"twinlink","v":1,"role":"desktop","name":<电脑名>,
// "host":<局域网IP>,"port":49321,"code":"123456"}；配对码 6 位、5 分钟过期、
// 一次性（成功即作废）、失败 5 次作废。手机扫码后 POST /v1/pair
// {"code","phoneName","phoneHost","phonePort"} 到电脑内嵌 receiver，
// 成功 200 {"token","desktopName"}，失败 401/403 + error.code。仅局域网。

/// 6 位配对码（随机数取模、补零，如 42 -> "000042"；负数取绝对值）。
func pairingCode(fromRandomValue value: Int) -> String {
    String(format: "%06d", abs(value % 1_000_000))
}

/// JSON 字符串转义（二维码 JSON 手工组装用，保持协议字段顺序）。
func jsonEscapedString(_ text: String) -> String {
    var out = ""
    for scalar in text.unicodeScalars {
        switch scalar {
        case "\"": out += "\\\""
        case "\\": out += "\\\\"
        case "\n": out += "\\n"
        case "\r": out += "\\r"
        case "\t": out += "\\t"
        default:
            if scalar.value < 0x20 {
                out += String(format: "\\u%04x", scalar.value)
            } else {
                out.unicodeScalars.append(scalar)
            }
        }
    }
    return out
}

/// 电脑端配对二维码内容（role=desktop，与手机端 role=phone 的码区分；
/// 字段顺序与协议示例一致）。
func desktopPairingQRPayload(name: String, host: String, port: Int,
                             code: String) -> String {
    "{\"app\":\"twinlink\",\"v\":1,\"role\":\"desktop\","
        + "\"name\":\"\(jsonEscapedString(name))\","
        + "\"host\":\"\(jsonEscapedString(host))\",\"port\":\(port),"
        + "\"code\":\"\(jsonEscapedString(code))\"}"
}

/// token 的 hex 编码（32 字节 -> 64 位小写 hex，与协议一致）。
func hexToken(bytes: [UInt8]) -> String {
    bytes.map { String(format: "%02x", $0) }.joined()
}

/// 一次配对尝试的结果（httpStatus/errorCode 与 receiver 响应一一对应）。
enum PairAttemptOutcome: Equatable {
    case success
    /// 码不对，还可再试 remainingAttempts 次。
    case invalid(remainingAttempts: Int)
    /// 已过期 / 已用过 / 没有生效中的码，须在电脑上刷新二维码。
    case expired
    /// 失败达 5 次，码已作废，须刷新。
    case tooManyAttempts

    var httpStatus: Int {
        switch self {
        case .success: return 200
        case .expired: return 401
        case .invalid, .tooManyAttempts: return 403
        }
    }

    var errorCode: String {
        switch self {
        case .success: return ""
        case .expired: return "pairing_expired"
        case .invalid: return "pairing_invalid"
        case .tooManyAttempts: return "too_many_attempts"
        }
    }

    var message: String {
        switch self {
        case .success: return "配对成功"
        case .expired: return "配对码已过期或已使用，请在电脑上刷新二维码再扫"
        case .invalid(let remaining):
            return "配对码不正确，还可再试 \(remaining) 次"
        case .tooManyAttempts: return "配对失败次数过多，配对码已作废，请在电脑上刷新二维码"
        }
    }
}

/// 生效中的桌面配对码（状态机：过期/一次性/失败限次都在这里判定，可测）。
struct DesktopPairingChallenge: Equatable {
    var code: String
    var expiresAt: Date
    var failedAttempts: Int = 0
    var consumed: Bool = false
    var voided: Bool = false

    static let ttl: TimeInterval = 300
    static let maxFailedAttempts = 5

    init(code: String, now: Date) {
        self.code = code
        self.expiresAt = now.addingTimeInterval(Self.ttl)
    }

    func isExpired(now: Date) -> Bool { now >= expiresAt }

    /// 还剩多少秒（过期/已用/已作废为 0），界面倒计时用。
    func remainingSeconds(now: Date) -> Int {
        guard !consumed, !voided else { return 0 }
        return max(0, Int(expiresAt.timeIntervalSince(now).rounded(.up)))
    }

    /// 校验一次提交的码。成功即作废（一次性）；错码计数，满 5 次作废；
    /// 过期/已用不再计数（码本身已死，计数无意义）。
    mutating func attempt(submitted: String, now: Date) -> PairAttemptOutcome {
        if voided { return .tooManyAttempts }
        if consumed || isExpired(now: now) { return .expired }
        let candidate = submitted.trimmingCharacters(in: .whitespacesAndNewlines)
        if candidate == code {
            consumed = true
            return .success
        }
        failedAttempts += 1
        if failedAttempts >= Self.maxFailedAttempts {
            voided = true
            return .tooManyAttempts
        }
        return .invalid(remainingAttempts: Self.maxFailedAttempts - failedAttempts)
    }
}

/// 倒计时文案：299 -> "4:59"，0 -> "已过期"。
func pairingCountdownText(remainingSeconds: Int) -> String {
    guard remainingSeconds > 0 else { return "已过期" }
    return String(format: "%d:%02d", remainingSeconds / 60, remainingSeconds % 60)
}

/// 进入「App 扫码」区（补同步提示跳转 / 切连接页 / 点宫格）一律换新码，
/// 不看旧码还剩多久——剩几秒的码扫到一半过期最坑。一次跳转会同时
/// 触发 tab / connMode / goConnect 多个入口，2 秒内只真刷新一次，
/// 避免连环生成、码在眼前跳变；手动点「刷新二维码」不受此限。
let companionPairEntryRefreshWindow: TimeInterval = 2
func shouldRefreshCompanionPairingOnEntry(lastEntryRefreshAt: Date?,
                                          now: Date) -> Bool {
    guard let last = lastEntryRefreshAt else { return true }
    return now.timeIntervalSince(last) >= companionPairEntryRefreshWindow
}

/// 手机扫码后 POST /v1/pair 的请求（解析后）。
struct DesktopPairRequest: Equatable {
    var code: String
    var phoneName: String
    var phoneHost: String
    var phonePort: Int
}

/// 解析 /v1/pair 请求体。code 必填（字符串或数字都收，数字补零到 6 位）；
/// phoneName 缺省「手机」，phoneHost 缺省用 TCP 来源地址，phonePort
/// 缺省/非法用 49322。坏 JSON / 没 code 返回 nil（不计失败次数）。
func parseDesktopPairRequest(body: Data, fallbackHost: String,
                             defaultPort: Int = 49322) -> DesktopPairRequest? {
    guard let obj = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any]
    else { return nil }
    let code: String
    if let s = obj["code"] as? String {
        code = s.trimmingCharacters(in: .whitespacesAndNewlines)
    } else if let n = obj["code"] as? Int {
        code = pairingCode(fromRandomValue: n)
    } else {
        return nil
    }
    guard !code.isEmpty else { return nil }
    let name = (obj["phoneName"] as? String)?
        .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let host = (obj["phoneHost"] as? String)?
        .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let port = obj["phonePort"] as? Int ?? defaultPort
    return DesktopPairRequest(
        code: code,
        phoneName: name.isEmpty ? "手机" : name,
        phoneHost: host.isEmpty ? fallbackHost : host,
        phonePort: (1...65535).contains(port) ? port : defaultPort)
}

/// /v1/pair 成功响应体 {"token","desktopName"}。
func desktopPairSuccessBody(token: String, desktopName: String) -> Data {
    let obj: [String: Any] = ["token": token, "desktopName": desktopName]
    return (try? JSONSerialization.data(withJSONObject: obj)) ?? Data("{}".utf8)
}

// MARK: - 投屏一体控制（底部导航三键 + 侧边工具栏，同窗可折叠）
// 第五批改版（老板真机反馈）：旧版是一个覆盖整个投屏窗口的 L 形
// 面板，靠 hitTest 返回 nil 指望点击穿透——但跨窗口不穿透，面板
// 把投屏画面点击和窗口拖动全吃掉（控制不了、拖不动、右上角还
// 有形状描边残留小三角）。新版拆成两条窄面板：底栏一条、侧栏
// 一条，只贴窗口底边/右缘外（空间不够才压内侧边缘），投屏窗口
// 本体完全不被覆盖，点击/拖动走 scrcpy 原生通道。底部三键按
// 手机导航样式 ≡ ⌂ ↩ 只图标小尺寸；侧边只图标、悬停 tooltip。

struct MirrorBarKeyAction: Equatable {
    var label: String
    var icon: String
    var keyCode: Int      // adb input keyevent 码
    var shortcut: String  // App 内快捷键文案
}

/// 按键类按钮与快捷键（⌘1/2/3/0、⌘↑/↓，避开文本编辑常用键）。
let mirrorBarKeyActions: [MirrorBarKeyAction] = [
    MirrorBarKeyAction(label: "返回", icon: "undo", keyCode: 4, shortcut: "⌘1"),
    MirrorBarKeyAction(label: "主页", icon: "home", keyCode: 3, shortcut: "⌘2"),
    MirrorBarKeyAction(label: "多任务", icon: "menu", keyCode: 187, shortcut: "⌘3"),
    MirrorBarKeyAction(label: "音量+", icon: "volume-2", keyCode: 24, shortcut: "⌘↑"),
    MirrorBarKeyAction(label: "音量−", icon: "volume-1", keyCode: 25, shortcut: "⌘↓"),
    MirrorBarKeyAction(label: "电源", icon: "power", keyCode: 26, shortcut: "⌘0"),
]

/// 底部导航三键（手机导航样式，只图标）：≡ 多任务 / ⌂ 主页 / ↩ 返回。
struct MirrorNavKey: Equatable {
    var glyph: String
    var label: String
    var keyCode: Int
    var shortcut: String
}

let mirrorNavKeys: [MirrorNavKey] = [
    MirrorNavKey(glyph: "≡", label: "多任务", keyCode: 187, shortcut: "⌘3"),
    MirrorNavKey(glyph: "⌂", label: "主页", keyCode: 3, shortcut: "⌘2"),
    MirrorNavKey(glyph: "↩", label: "返回", keyCode: 4, shortcut: "⌘1"),
]

/// 侧边工具栏图标（只图标，悬停 tooltip 出文字）：label -> 语义图标名
/// （四端共用，见 docs/icon-mapping.md；Mac 渲染走 AppIcon）。
let mirrorSideIcons: [String: String] = [
    "音量−": "volume-1",
    "音量+": "volume-2",
    "电源": "power",
    "截图": "camera",
    "录屏": "record",
    "停录屏": "stop-circle",
    "全屏": "maximize",
    "粘贴": "clipboard",
    "停投屏": "x",
]

/// 一体控制尺寸：底部导航栏高 / 折叠细栏高 / 侧边工具栏宽（简约小）。
let mirrorBarBottomHeight: CGFloat = 34
let mirrorBarCollapsedHeight: CGFloat = 20
let mirrorBarSideWidth: CGFloat = 44

/// 一体控制布局（Cocoa 坐标）：底栏、侧栏各是一个独立窄面板的
/// frame，绝不覆盖投屏窗口本体（空间不够压内侧时也只压边缘条）。
/// panelFrame 为两条并集外接框，仅供预览/测试定位，不是真窗口。
/// sideFrame 折叠时为 nil（侧栏面板收起）。
struct MirrorBarLayout: Equatable {
    var panelFrame: CGRect
    var bottomFrame: CGRect
    var sideFrame: CGRect?
    var windowFrame: CGRect
    var windowWidth: CGFloat
    var windowHeight: CGFloat
    var bottomHeight: CGFloat
    var sideWidth: CGFloat
    var sideOutside: Bool
    var bottomBelow: Bool
    var collapsed: Bool
}

/// 算底栏/侧栏 frame：底栏贴窗口底边（下方有空间放外侧，否则压
/// 窗口底部内侧一条），侧栏贴窗口右缘（右侧有空间放外侧，否则
/// 压右缘内侧一条）；底栏宽度含侧栏外侧的角部，与侧栏零间隙拼
/// 成一体。折叠时只有底部细栏。screenFrame 为窗口所在屏整屏。
func mirrorBarLayout(windowFrame: CGRect, collapsed: Bool,
                     screenFrame: CGRect) -> MirrorBarLayout {
    let bottomHeight = collapsed ? mirrorBarCollapsedHeight
                                 : mirrorBarBottomHeight
    let sideWidth = collapsed ? 0 : mirrorBarSideWidth
    let sideOutside = !collapsed
        && windowFrame.maxX + sideWidth <= screenFrame.maxX
    let bottomBelow = windowFrame.minY - bottomHeight >= screenFrame.minY
    let bottomWidth = windowFrame.width + (sideOutside ? sideWidth : 0)
    let bottomFrame = CGRect(
        x: windowFrame.minX,
        y: bottomBelow ? windowFrame.minY - bottomHeight
                       : windowFrame.minY,
        width: bottomWidth, height: bottomHeight)
    var sideFrame: CGRect? = nil
    if !collapsed {
        let sideY = bottomBelow ? windowFrame.minY
                                : windowFrame.minY + bottomHeight
        let sideHeight = windowFrame.height
            - (bottomBelow ? 0 : bottomHeight)
        sideFrame = CGRect(
            x: sideOutside ? windowFrame.maxX
                           : windowFrame.maxX - sideWidth,
            y: sideY, width: sideWidth, height: sideHeight)
    }
    let union = sideFrame.map { bottomFrame.union($0) } ?? bottomFrame
    return MirrorBarLayout(
        panelFrame: union,
        bottomFrame: bottomFrame,
        sideFrame: sideFrame,
        windowFrame: windowFrame,
        windowWidth: windowFrame.width,
        windowHeight: windowFrame.height,
        bottomHeight: bottomHeight,
        sideWidth: sideWidth,
        sideOutside: sideOutside,
        bottomBelow: bottomBelow,
        collapsed: collapsed)
}

/// 控制条是否盖住投屏窗口本体：外侧模式必须为 false（点击/拖动
/// 直达 scrcpy）；压内侧时只允许盖边缘条（底/右各一条），窗口
/// 中心区域永远不盖。供测试守住「不吃点击」这条底线。
func mirrorBarCoversWindowCenter(layout: MirrorBarLayout) -> Bool {
    let center = CGPoint(x: layout.windowFrame.midX,
                         y: layout.windowFrame.midY)
    if layout.bottomFrame.contains(center) { return true }
    if let side = layout.sideFrame, side.contains(center) { return true }
    return false
}

/// 多设备投屏窗口标题（区分窗口、底部栏按进程匹配窗口用）。
func mirrorWindowTitle(model: String, serial: String) -> String {
    let name = model.isEmpty ? serial : model
    return "手机投屏 · \(name)"
}

// MARK: - 粘贴二维码 / 链接判定、延迟文案

/// 剪贴板文字是链接还是普通文字。
func clipboardTextKind(_ text: String) -> String {
    let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
    return (t.hasPrefix("http://") || t.hasPrefix("https://")) ? "url" : "text"
}

func latencyText(ms: Int?) -> String {
    guard let ms = ms else { return "延迟 —" }
    return "延迟约 \(ms)ms"
}

/// 解析 ping 输出的 time=xx.x ms（adb 往返估算的兜底解析）。
func parsePingMs(_ out: String) -> Int? {
    guard let r = out.range(of: "time=") else { return nil }
    let rest = out[r.upperBound...]
    let num = rest.prefix(while: { $0.isNumber || $0 == "." })
    guard let v = Double(num) else { return nil }
    return Int(v.rounded())
}

// MARK: - 第二批：扫描合并 / 热点码 / 发送分类 / 代理配置（纯逻辑，可测）

/// 扫描手机合并列表的输入（附近发现的同步通道）。
struct ScanDiscoveredInput: Equatable {
    var name: String
    var host: String
}

/// 扫描手机合并列表的输入（adb 投屏通道）。
/// battery 是去重弱信号（型号+电量）用的，没查到传 nil。
struct ScanAdbInput: Equatable {
    var serial: String
    var model: String
    var battery: Int? = nil
}

/// 合并后的一行：一台手机一条，两条通道状态分开标。
struct ScanRow: Equatable, Identifiable {
    var id: String
    var name: String
    var host: String          // 同步通道地址（没发现时为空）
    var serial: String        // 投屏通道主 serial（没连上时为空）
    var serials: [String] = []  // 同一台的全部 adb serial（主 serial 在首位）
    var syncSeen: Bool        // 附近发现到了（同步通道可达）
    var mirrorOn: Bool        // adb 已连（投屏通道通）
    var paired: Bool          // 已配对伴侣
}

/// 名字归一化：去掉下划线/空格/大小写差异，方便把 adb model 与发现名对上。
func normalizedDeviceName(_ name: String) -> String {
    name.lowercased().filter { $0.isLetter || $0.isNumber }
}

/// serial 里的主机部分（192.168.1.10:37123 -> 192.168.1.10；USB serial 原样）。
func serialHostPart(_ serial: String) -> String {
    if serial.contains("_tcp") { return "" }
    if let idx = serial.lastIndex(of: ":"),
       Int(serial[serial.index(after: idx)...]) != nil {
        return String(serial[..<idx]).trimmingCharacters(
            in: CharacterSet(charactersIn: "[]"))
    }
    return serial
}

// MARK: - adb 双通道去重（同一台手机 mDNS + IP:port 只显示一行）
//
// 扫码配对后 adb devices 常同时有两条同手机：
//   adb-<硬件标识>._adb-tls-connect._tcp（mDNS 自动连接）和
//   192.168.x.x:<端口>（扫码后手动 connect 的 IP 通道）。
// 按设备身份合并，信号分两档：
// 强信号（任一命中即同一台）：serial 完全相同；两条 IP:port 同 host
//   （端口变了还是那台）；mDNS 中段硬件标识与另一条 mDNS 标识或裸
//   serial（USB）相同/互为「标识-后缀」前缀。
// 弱信号（注明：启发式）：一条 mDNS + 一条 IP:port，型号归一化相同
//   且电量都查到且相同。型号相同 alone 不够（两台真同型号不能误
//   合并）；同型号+同电量的候选超过两条、配对有歧义时也不合并，
//   宁可暂时两行等强信号，也不把两台真机并成一台。
// 主 serial 选 IP:port 不选 mDNS：IP 通道 host 已知，能和同步配对/
//   发现按 host 对上、判当前台；直连不依赖 Bonjour 解析（TUN/本地
//   网络权限挡 mDNS 是已踩过的坑）。代价是 IP/端口变了要重连，那由
//   自动重连兜底；mDNS serial 保留在 serials 别名里，投屏中/当前台
//   任一别名命中都算这台命中。裸 serial（USB）最稳，优先于 IP。

/// serial 形态：mDNS（_adb-tls-connect._tcp）/ IP:port / 裸 serial（USB）。
enum AdbSerialKind: Equatable { case mdns, ipPort, bare }

func adbSerialKind(_ serial: String) -> AdbSerialKind {
    if serial.contains("_adb-tls") && serial.contains("_tcp") { return .mdns }
    let host = serialHostPart(serial)
    if host != serial, isPrivateLANHost(host) { return .ipPort }
    return .bare
}

/// mDNS serial 中段硬件标识：adb-<标识>._adb-tls-connect._tcp -> <标识>。
/// 不是 mDNS 形态返回 nil。
func mdnsHardwareID(_ serial: String) -> String? {
    guard adbSerialKind(serial) == .mdns,
          let dot = serial.range(of: "._adb-tls") else { return nil }
    var head = String(serial[..<dot.lowerBound])
    if head.hasPrefix("adb-") { head = String(head.dropFirst(4)) }
    // Bonjour 冲突后缀「 (2)」/「（2）」不是硬件标识的一部分：
    // 同一台新旧两条广播常一条带后缀、一条不带（2027-01-01 真机
    // adb devices 同时有 adb-<id> 与 adb-<id> (2) 两条），不剥掉
    // hardwareIDsMatch 对不上、去重拆成两台。
    if let last = head.last, last == ")" || last == "）" {
        let open: Character = last == ")" ? "(" : "（"
        if let idx = head.lastIndex(of: open) {
            let inner = head[head.index(after: idx)..<head.index(before: head.endIndex)]
            if !inner.isEmpty, inner.allSatisfy({ $0.isNumber }) {
                head = String(head[..<idx])
                    .trimmingCharacters(in: .whitespaces)
            }
        }
    }
    return head.isEmpty ? nil : head
}

/// 硬件标识对上：完全相同，或一方是另一方的「标识-随机后缀」形态
/// （mDNS 服务名常是 adb-<serial>-<随机段>），或两边去掉随机后缀段
/// 后标识相同。标识本体至少 6 字符（去后缀比对至少 8），防短前缀误撞。
func hardwareIDsMatch(_ a: String, _ b: String) -> Bool {
    if a == b { return !a.isEmpty }
    let (short, long) = a.count < b.count ? (a, b) : (b, a)
    if short.count >= 6 && long.hasPrefix(short + "-") { return true }
    func base(_ id: String) -> String? {
        guard let dash = id.lastIndex(of: "-") else { return nil }
        let head = String(id[..<dash])
        let tail = id[id.index(after: dash)...]
        return head.count >= 8 && !tail.isEmpty && tail.count <= 8
            ? head : nil
    }
    if let baseA = base(a), let baseB = base(b) { return baseA == baseB }
    return false
}

/// 主 serial 优先级：裸 serial（USB）< IP:port < mDNS（越小越优先）。
func adbSerialPriority(_ serial: String) -> Int {
    switch adbSerialKind(serial) {
    case .bare: return 0
    case .ipPort: return 1
    case .mdns: return 2
    }
}

/// 去重后的一台 adb 设备：主 serial + 全部别名 + 合并的型号/电量/host。
struct DedupedAdbDevice: Equatable {
    var serial: String       // 主 serial
    var serials: [String]    // 全部别名，主 serial 在首位
    var model: String
    var battery: Int?
    var host: String         // IP 通道的 host（无 IP 通道为空）
}

/// 把 adb 设备清单按身份去重（规则见本节头注释）。保持首次出现顺序。
func dedupeAdbDevices(
    _ inputs: [(serial: String, model: String, battery: Int?)]
) -> [DedupedAdbDevice] {
    let items = inputs.filter { !$0.serial.isEmpty }
    guard !items.isEmpty else { return [] }
    var parent = Array(items.indices)
    func root(_ i: Int) -> Int {
        var r = i
        while parent[r] != r { r = parent[r] }
        var c = i
        while parent[c] != r { let next = parent[c]; parent[c] = r; c = next }
        return r
    }
    func union(_ a: Int, _ b: Int) {
        let (ra, rb) = (root(a), root(b))
        if ra != rb { parent[max(ra, rb)] = min(ra, rb) }
    }
    // 强信号
    for i in items.indices {
        for j in items.indices where j > i {
            let a = items[i], b = items[j]
            if a.serial == b.serial { union(i, j); continue }
            let ka = adbSerialKind(a.serial), kb = adbSerialKind(b.serial)
            if ka == .ipPort && kb == .ipPort
                && serialHostPart(a.serial) == serialHostPart(b.serial) {
                union(i, j); continue
            }
            let idA = mdnsHardwareID(a.serial)
                ?? (ka == .bare ? a.serial : nil)
            let idB = mdnsHardwareID(b.serial)
                ?? (kb == .bare ? b.serial : nil)
            if let idA, let idB, hardwareIDsMatch(idA, idB) {
                union(i, j)
            }
        }
    }
    // 弱信号：mDNS + IP:port，型号+电量都相同，且配对无歧义。
    // 歧义按强信号组数算，不按条目数：同一台三条通道（IP + 两条
    // mDNS 新旧广播，2027-01-01 真机实测）强信号已并成两组时
    // 不算歧义；两台真同型号各自双通道是四组，分不清谁配谁，
    // 整组不合并。伙伴也按组记，组内多条别名不算多个伙伴。
    var weakGroupPartners: [Int: Set<Int>] = [:]
    var weakRepresentative: [Int: Int] = [:]
    for i in items.indices where adbSerialKind(items[i].serial) == .mdns {
        for j in items.indices
        where adbSerialKind(items[j].serial) == .ipPort {
            let a = items[i], b = items[j]
            let modelKey = normalizedDeviceName(a.model)
            guard !modelKey.isEmpty,
                  modelKey == normalizedDeviceName(b.model),
                  let batteryA = a.battery, let batteryB = b.battery,
                  batteryA == batteryB else { continue }
            let sharingGroups = Set(items.indices.filter {
                normalizedDeviceName(items[$0].model) == modelKey
                    && items[$0].battery == batteryA
            }.map { root($0) }).count
            guard sharingGroups <= 2 else { continue }
            let (ri, rj) = (root(i), root(j))
            guard ri != rj else { continue }
            weakGroupPartners[ri, default: []].insert(rj)
            weakGroupPartners[rj, default: []].insert(ri)
            weakRepresentative[ri] = i
            weakRepresentative[rj] = j
        }
    }
    for (group, partners) in weakGroupPartners where partners.count == 1 {
        if let partner = partners.first,
           weakGroupPartners[partner]?.count == 1,
           let a = weakRepresentative[group],
           let b = weakRepresentative[partner] {
            union(a, b)
        }
    }
    // 按组收拢：主 serial 按优先级、其余别名跟在后面
    var groups: [Int: [Int]] = [:]
    var order: [Int] = []
    for i in items.indices {
        let r = root(i)
        if groups[r] == nil { order.append(r) }
        groups[r, default: []].append(i)
    }
    return order.map { r in
        let members = (groups[r] ?? []).sorted {
            let pa = adbSerialPriority(items[$0].serial)
            let pb = adbSerialPriority(items[$1].serial)
            return pa != pb ? pa < pb : $0 < $1
        }
        let primary = items[members[0]]
        let host = members.lazy
            .map { serialHostPart(items[$0].serial) }
            .first { isPrivateLANHost($0) } ?? ""
        return DedupedAdbDevice(
            serial: primary.serial,
            serials: members.map { items[$0].serial },
            model: members.lazy.map { items[$0].model }
                .first { !$0.isEmpty } ?? "",
            battery: primary.battery ?? members.lazy
                .compactMap { items[$0].battery }.first,
            host: host)
    }
}

/// 合并「附近发现」与 adb 设备列表：同一台手机只出现一次。
/// adb 先按身份去重（mDNS+IP 双通道并一行）；发现对上规则：
/// 先按 host 精确对，host 对不上再按归一化名字互含（且该行 host
/// 未知，防同型号另一台按名字误并）。
/// 顺序：投屏已通的在前，其余按发现顺序。
func mergeScanRows(discovered: [ScanDiscoveredInput],
                   adb: [ScanAdbInput],
                   pairedHosts: Set<String>) -> [ScanRow] {
    var rows: [ScanRow] = dedupeAdbDevices(
        adb.map { (serial: $0.serial, model: $0.model, battery: $0.battery) }
    ).map { device in
        ScanRow(
            id: "adb:\(device.serial)",
            name: device.model.isEmpty ? device.serial : device.model,
            host: device.host,
            serial: device.serial,
            serials: device.serials,
            syncSeen: false,
            mirrorOn: true,
            paired: !device.host.isEmpty && pairedHosts.contains(device.host))
    }
    let knownHosts = Set(rows.map { $0.host }.filter { !$0.isEmpty })
        .union(pairedHosts)
    for phone in dedupeDiscoveredInputs(discovered,
                                        knownHosts: knownHosts) {
        let nameKey = normalizedDeviceName(phone.name)
        let match = rows.firstIndex { row in
            !phone.host.isEmpty && row.host == phone.host
        } ?? rows.firstIndex { row in
            guard row.host.isEmpty || row.host == phone.host else {
                return false
            }
            let rowKey = normalizedDeviceName(row.name)
            return !nameKey.isEmpty && !rowKey.isEmpty
                && (rowKey.contains(nameKey) || nameKey.contains(rowKey))
        }
        if let i = match {
            rows[i].syncSeen = true
            if rows[i].host.isEmpty { rows[i].host = phone.host }
            if pairedHosts.contains(phone.host) { rows[i].paired = true }
            // 发现名通常是用户给手机起的名字，比 adb model 更亲切
            if !phone.name.isEmpty { rows[i].name = phone.name }
        } else {
            rows.append(ScanRow(
                id: "sync:\(phone.host.isEmpty ? phone.name : phone.host)",
                name: phone.name,
                host: phone.host,
                serial: "",
                syncSeen: true,
                mirrorOn: false,
                paired: pairedHosts.contains(phone.host)))
        }
    }
    // 同设备列表口径：已有同名已连接行（投屏通，或已配对）时，
    // 隐藏同名未连接旧广播残留，只显示一台。投屏已通时连同名
    // 旧配对广播（host 对不上投屏行）也隐藏；只有配对时隐藏
    // 同名未配对广播，配对行本身保留。
    let mirrorNames = Set(rows.filter { $0.mirrorOn }
        .map { deviceBroadcastKey($0.name) }.filter { !$0.isEmpty })
    let pairedNames = Set(rows.filter { $0.paired }
        .map { deviceBroadcastKey($0.name) }.filter { !$0.isEmpty })
    guard !mirrorNames.isEmpty || !pairedNames.isEmpty else {
        return rows
    }
    return rows.filter { row in
        if row.mirrorOn { return true }
        let key = deviceBroadcastKey(row.name)
        if mirrorNames.contains(key) { return false }
        if pairedNames.contains(key) && !row.paired { return false }
        return true
    }
}

/// 解析 Wi-Fi 二维码文本 WIFI:T:WPA;S:<名>;P:<密码>;;（热点直连扫/粘用）。
/// 支持 \; \: \\ \, 转义；没 S 返回 nil，开放网络 P 可空。
func parseWifiQRCode(_ text: String) -> (ssid: String, password: String)? {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard trimmed.uppercased().hasPrefix("WIFI:") else { return nil }
    var fields: [String: String] = [:]
    var key = ""
    var value = ""
    var inValue = false
    var escaped = false
    for ch in trimmed.dropFirst(5) {
        if escaped {
            if inValue { value.append(ch) } else { key.append(ch) }
            escaped = false
            continue
        }
        switch ch {
        case "\\": escaped = true
        case ":" where !inValue: inValue = true
        case ";":
            if inValue { fields[key.uppercased()] = value }
            key = ""; value = ""; inValue = false
        default:
            if inValue { value.append(ch) } else { key.append(ch) }
        }
    }
    if inValue && !key.isEmpty { fields[key.uppercased()] = value }
    guard let ssid = fields["S"], !ssid.isEmpty else { return nil }
    return (ssid, fields["P"] ?? "")
}

/// 发送框自动判断：这段文字该去哪。
enum SendKind: Equatable {
    case link      // 手机浏览器打开
    case text      // 手机剪贴板
    case wifiCode  // 热点码（引导去热点直连）
}

func sendKind(forText text: String) -> SendKind {
    let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
    if parseWifiQRCode(t) != nil { return .wifiCode }
    if clipboardTextKind(t) == "url" && !t.contains(" ") && !t.contains("\n") {
        return .link
    }
    return .text
}

/// 剪贴板内容该走哪条发送通道（发送框 ⌘V / 粘贴按钮共用判定）。
/// 优先级：文件 URL > PNG > JPEG > 其他图片 > 文字。
/// 文件排第一：Finder 复制文件时剪贴板常同时带图标/预览图，
/// 按文件发才能保留原名原格式（图片文件仍由文件通道进相册）；
/// 网页复制图片常同时带链接文字，按图发不误发链接。
enum PasteboardSendKind: Equatable {
    case files       // 文件 URL：走现有文件发送通道（APK 安装/图进相册/其余 Download）
    case pngImage    // PNG 原始数据直发
    case jpegImage   // JPEG 原始数据直发（不转码、不丢画质）
    case otherImage  // TIFF 等其他图片：转 PNG 再发
    case text        // 纯文字/链接
    case none        // 没有可发内容
}

func pasteboardSendKind(hasFileURLs: Bool, hasPNG: Bool, hasJPEG: Bool,
                        hasOtherImage: Bool, hasText: Bool)
    -> PasteboardSendKind {
    if hasFileURLs { return .files }
    if hasPNG { return .pngImage }
    if hasJPEG { return .jpegImage }
    if hasOtherImage { return .otherImage }
    if hasText { return .text }
    return .none
}

/// 广播去重键：归一化名字再去掉 Bonjour 冲突后缀「 (2)」/「（2）」/
/// 「 #2」——同一台手机新旧两条广播常一个带后缀、一个不带，
/// 按原名比对会当成两台。只剥括号/井号数字后缀，不剥型号尾数。
func deviceBroadcastKey(_ name: String) -> String {
    var s = name.trimmingCharacters(in: .whitespaces)
    if let last = s.last, last == ")" || last == "）" {
        let open: Character = last == ")" ? "(" : "（"
        if let idx = s.lastIndex(of: open) {
            let inner = s[s.index(after: idx)..<s.index(before: s.endIndex)]
            if !inner.isEmpty, inner.allSatisfy({ $0.isNumber }) {
                s = String(s[..<idx]).trimmingCharacters(in: .whitespaces)
            }
        }
    } else if let idx = s.lastIndex(of: "#") {
        let inner = s[s.index(after: idx)...]
            .trimmingCharacters(in: .whitespaces)
        if !inner.isEmpty, inner.allSatisfy({ $0.isNumber }) {
            s = String(s[..<idx]).trimmingCharacters(in: .whitespaces)
        }
    }
    return normalizedDeviceName(s)
}

/// 同一台手机的多条广播只留一条：按广播去重键收拢，
/// 优先留 host 已知的那条（对得上已配对/投屏地址），其次留
/// 有 host 的；名字归一化为空的不收拢（身份不明不误并）。
func dedupeDiscoveredInputs(_ discovered: [ScanDiscoveredInput],
                            knownHosts: Set<String>)
    -> [ScanDiscoveredInput] {
    var out: [ScanDiscoveredInput] = []
    for phone in discovered {
        let key = deviceBroadcastKey(phone.name)
        guard !key.isEmpty,
              let i = out.firstIndex(where: {
                  deviceBroadcastKey($0.name) == key
              }) else {
            out.append(phone)
            continue
        }
        let existing = out[i]
        let existingKnown = !existing.host.isEmpty
            && knownHosts.contains(existing.host)
        let newKnown = !phone.host.isEmpty
            && knownHosts.contains(phone.host)
        if (newKnown && !existingKnown)
            || (existing.host.isEmpty && !phone.host.isEmpty) {
            out[i] = phone
        }
    }
    return out
}

/// 文件扩展名是不是图片（发送框：图片进相册，其余进 Download）。
func isImageFileName(_ name: String) -> Bool {
    ["jpg", "jpeg", "png", "gif", "heic", "heif", "webp", "bmp"]
        .contains((name as NSString).pathExtension.lowercased())
}

/// 用户可配置代理（只影响 TwinLink 自己的联网，不改系统代理）。
/// 密码不进这个结构：存钥匙串，落盘的只有下面字段。
struct ProxyConfig: Codable, Equatable {
    var enabled: Bool = false
    /// "http" | "socks5"
    var type: String = "http"
    var host: String = ""
    var port: Int = 7897
    var username: String = ""
    /// 绕过列表：这些地址直连。默认局域网段全直连（含热点网段）。
    var bypass: [String] = LAN_BYPASS_DEFAULT

    static let validTypes = ["http", "socks5"]

    func jsonData() -> Data {
        (try? JSONEncoder().encode(self)) ?? Data("{}".utf8)
    }

    static func from(jsonData data: Data) -> ProxyConfig? {
        guard var config = try? JSONDecoder().decode(ProxyConfig.self, from: data)
        else { return nil }
        if !validTypes.contains(config.type) { config.type = "http" }
        if !(1...65535).contains(config.port) { config.port = 7897 }
        config.host = config.host.trimmingCharacters(in: .whitespaces)
        config.bypass = config.bypass
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
        return config
    }

    /// 配置能不能用（开着且地址端口合法）；返回人话问题，nil 表示没问题。
    var problem: String? {
        guard enabled else { return nil }
        if host.isEmpty { return "代理地址还没填" }
        if host.contains(" ") || host.contains("/") {
            return "代理地址只填主机名或 IP，不要带 http:// 和路径"
        }
        if !(1...65535).contains(port) { return "代理端口要在 1–65535 之间" }
        return nil
    }

    var isUsable: Bool { enabled && problem == nil }
}

/// 默认绕过列表（局域网直连，含手机热点网段 192.168.43.x）。
let LAN_BYPASS_DEFAULT = ["192.168.0.0/16", "10.0.0.0/8", "172.16.0.0/12",
                          "*.local", "<local>", "localhost", "127.0.0.0/8"]

/// IPv4 转 32 位整数（CIDR 匹配用）；不是 IPv4 返回 nil。
func ipv4Value(_ host: String) -> UInt32? {
    let parts = host.split(separator: ".").map { Int($0) }
    guard parts.count == 4,
          parts.allSatisfy({ $0 != nil && (0...255).contains($0!) })
    else { return nil }
    return parts.reduce(UInt32(0)) { ($0 << 8) | UInt32($1!) }
}

/// host 是否命中一条绕过规则：精确、*.后缀、CIDR、<local>（无点主机名）。
func bypassRuleMatches(rule: String, host: String) -> Bool {
    let r = rule.trimmingCharacters(in: .whitespaces).lowercased()
    let h = host.trimmingCharacters(in: .whitespaces).lowercased()
        .trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
    guard !r.isEmpty, !h.isEmpty else { return false }
    if r == "<local>" { return !h.contains(".") }
    if r.hasPrefix("*.") { return h.hasSuffix(String(r.dropFirst())) }
    if r.contains("/") {
        let parts = r.split(separator: "/").map(String.init)
        guard parts.count == 2, let base = ipv4Value(parts[0]),
              let bits = Int(parts[1]), (0...32).contains(bits),
              let value = ipv4Value(h) else { return false }
        if bits == 0 { return true }
        let mask = UInt32.max << (32 - bits)
        return (base & mask) == (value & mask)
    }
    return r == h
}

/// 这个地址该不该绕过代理直连。
func shouldBypassProxy(host: String, bypass: [String]) -> Bool {
    bypass.contains { bypassRuleMatches(rule: $0, host: host) }
}

/// 暂存待发的发送项（手机不在线时排队，上线自动发）。
struct PendingSend: Codable, Equatable, Identifiable {
    var id: String
    /// "link" | "text" | "file"（file 的 payload 是本机文件路径）
    var kind: String
    var payload: String
    var label: String
    var queuedAt: Double
}

// MARK: - 任务导航 / 双通道状态 / 新手引导 / 人话错误 / 多设备

/// 五类任务导航（连接 / 投屏 / 发送 / 同步 / 设置）。
/// 归类：应用并入投屏（点应用在手机打开，属操控）；文件/相册并入发送
/// （传文件、取文件、导出相册都是两边搬东西）；记录并入设置高级区。
enum TaskTab: Int, CaseIterable, Equatable {
    case connection = 0
    case mirror = 1
    case send = 2
    case sync = 3
    case settings = 4

    var title: String {
        switch self {
        case .connection: return "连接"
        case .mirror: return "投屏"
        case .send: return "发送"
        case .sync: return "同步"
        case .settings: return "设置"
        }
    }
}

/// 打开 App 先落哪页：首次打开落连接页（自动扫描 + 引导）；
/// 投屏已连落投屏页；只有同步配对落发送页；都没连落连接页。
func initialTaskTab(hasOnboarded: Bool, mirrorConnected: Bool,
                    syncPaired: Bool) -> TaskTab {
    if !hasOnboarded { return .connection }
    if mirrorConnected { return .mirror }
    if syncPaired { return .send }
    return .connection
}

/// 双通道状态（常驻状态条用）：两条通道分开判，缺哪条给哪条的补法。
struct ChannelState: Equatable {
    var mirrorOn: Bool
    var syncOn: Bool
    var mirrorDetail: String   // 已连接 / 未连接 / 待授权
    var syncDetail: String     // 已连接 / 未连接 / 检查中
    /// 缺投屏时按钮文案（已通为 nil，点状态点改去投屏页）。
    var mirrorFixTitle: String?
    /// 缺同步时按钮文案（已通为 nil，点状态点改去同步页）。
    var syncFixTitle: String?
    /// 没配对同步时的补法提示（写清需手机 App 扫码连接；已配对
    /// 没响应走重连、不出这条；已通为 nil）。点提示跳连接页
    /// 「App 扫码」面板并滚动定位到二维码。
    var syncFixHint: String?
}

/// 补同步提示文案（状态条/同步页/设备行共用，写清要手机 App 扫码）。
let syncFixHintText = "同步还没连上：需手机 App 扫码连接，点这里去扫码"

/// syncReachable：nil = 还没探活出结果（检查中），true 已连接，
/// false 未连接。术语统一：状态只说已连接/未连接，恢复只说重新连接。
func makeChannelState(mirrorConnected: Bool, connType: String,
                  unauthorized: Bool, syncPaired: Bool,
                  syncReachable: Bool?) -> ChannelState {
    _ = connType  // 连接类型不进状态文案，状态只说已连接/未连接
    let mirrorDetail = mirrorConnected
        ? "已连接"
        : (unauthorized ? "待授权" : "未连接")
    let syncOn = syncPaired && syncReachable == true
    let syncDetail: String
    if !syncPaired { syncDetail = "未连接" }
    else if syncReachable == true { syncDetail = "已连接" }
    else if syncReachable == false { syncDetail = "未连接" }
    else { syncDetail = "检查中" }
    return ChannelState(
        mirrorOn: mirrorConnected,
        syncOn: syncOn,
        mirrorDetail: mirrorDetail,
        syncDetail: syncDetail,
        mirrorFixTitle: mirrorConnected ? nil : "补投屏",
        syncFixTitle: syncOn ? nil : (syncPaired ? "重新连接" : "补同步"),
        syncFixHint: (!syncOn && !syncPaired) ? syncFixHintText : nil)
}

/// 新手引导一步（首次打开弹窗三步；设置页「重新看引导」重开）。
/// 引导只在弹窗里，不再挂在同步页。
struct OnboardingStep: Equatable {
    var icon: String
    var title: String
    var body: String
}

let onboardingSteps: [OnboardingStep] = [
    OnboardingStep(
        icon: "connect",
        title: "第 1 步 · 连上手机",
        body: "已经在自动扫描附近手机了。手机和 Mac 同一个 Wi-Fi，在「连接」页设备列表点连接，手机上点允许。投屏和同步是两条通道：投屏管画面操控，同步管通知剪贴板——同步需手机 App 扫码连接，顶部状态条缺哪条点哪条补。"),
    OnboardingStep(
        icon: "mirror",
        title: "第 2 步 · 投屏和控制",
        body: "「投屏」页点开始投屏，最多同时投 4 台。投屏时底部是导航键（◁ 返回、○ 主页、▢ 多任务），音量、电源、截图、录屏、全屏、粘贴在右侧边工具栏，与投屏窗口一体、跟随移动，可折叠。快捷键也行：⌘1 返回、⌘2 主页、⌘3 多任务、⌘↑↓ 音量、⌘0 电源。"),
    OnboardingStep(
        icon: "send",
        title: "第 3 步 · 发送与同步",
        body: "「发送」页粘贴、拖入，或点发图片/发文件，自动送到当前设备。通知和剪贴板同步在「同步」页开关。投屏不用装手机 App；装上 TwinLink 手机版才有通知同步、剪贴板和文件快传，在「连接」页一键推送安装。"),
]

/// 错误发生在哪一步（决定人话文案的下一步建议）。
enum HumanErrorContext: String {
    case generic, pair, connect, discovery, mirror, transfer, file
    case install, hotspot, proxy, agent, receiver, link, sync
}

/// 系统/工具英文错误翻成人话：原因 + 下一步，绝不透传原文。
/// 已经是人话中文（且不含已知英文错误特征）的原样返回。
func humanErrorText(_ raw: String,
                    context: HumanErrorContext = .generic) -> String {
    let s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    let lower = s.lowercased()
    func has(_ needles: [String]) -> Bool {
        needles.contains { lower.contains($0) }
    }
    if has(["protocol fault", "couldn't read status", "could not read status"]) {
        return "配对被手机中断了。下一步：刷新二维码再扫一次；还不行就把手机无线调试关开一次，再扫。"
    }
    if has(["no route to host", "host is unreachable", "network is unreachable",
            "operation not permitted", "permission denied (connect"]) {
        return "网络到不了手机：不是代理 TUN 绕走了局域网，就是本地网络权限没给，两种修法不一样。下一步：去连接页点「开始诊断」，它会分清是哪一种——TUN 挡路不用关 TUN，照诊断页步骤给代理软件加局域网直连规则（现成规则可一键复制）；权限挡路去「系统设置 > 隐私与安全性 > 本地网络」允许 TwinLink。"
    }
    if has(["connection refused", "econnrefused"]) {
        return "手机那边没开对应的服务，或端口变了。下一步：确认手机无线调试/TwinLink 开着、和 Mac 同一个 Wi-Fi，再重新连接。"
    }
    if has(["timed out", "timeout", "time out"]) {
        return "等太久没回应。下一步：确认手机没锁屏、和 Mac 同一个 Wi-Fi，靠近路由器再试一次。"
    }
    if has(["unauthorized", "not authorized"]) {
        return "手机还没授权。下一步：拿起手机，点弹窗里的「允许 USB 调试」（勾上始终允许），再重试。"
    }
    if has(["device offline", "device not found", "no devices", "device '",
            "not found in", "error: closed", "connection reset",
            "broken pipe", "econnreset"]) {
        return "手机掉线了。下一步：确认手机无线调试开着、和 Mac 同一个 Wi-Fi，点「重新连接」；还不行重新扫码配对。"
    }
    if has(["no space left", "not enough space", "insufficient storage"]) {
        return "空间不够了。下一步：删掉手机或 Mac 上不用的大文件，腾出空间再试。"
    }
    if has(["install_failed", "failure_install", "install parse failed",
            "failed to install"]) {
        if has(["version_downgrade", "downgrade"]) {
            return "手机上已有更新的版本，装不了旧的。下一步：换新版安装包，或先卸载手机上的旧应用再装。"
        }
        if has(["incompatible", "signature", "certificates"]) {
            return "安装包签名和手机上已装的不一致。下一步：先卸载手机上的旧应用，再重新安装。"
        }
        return "手机拒绝安装。下一步：确认安装包完整、手机空间够、允许未知来源安装，再试一次。"
    }
    if has(["no such file", "not exist"]) {
        return "要找的文件不在了。下一步：刷新列表确认文件还在，或换个文件再试。"
    }
    if has(["read-only file system", "read only"]) {
        return "这个位置不让写。下一步：换到 Download 等可写文件夹再试。"
    }
    if has(["permission denied", "access denied", "not permitted"]) {
        return "没权限做这一步。下一步：确认手机已授权、文件没被占用，再重试。"
    }
    if has(["address already in use", "eaddrinuse"]) {
        return "端口被别的程序占了。下一步：关掉占用同一端口的旧程序，重启本 App 再试。"
    }
    if has(["could not resolve", "unknown host", "name or service not known",
            "nodename nor servname"]) {
        return "地址解析不了。下一步：核对填的地址没写错、网络正常，再试一次。"
    }
    if has(["ssl", "tls", "certificate"]) {
        return "安全连接没谈拢。下一步：确认手机和 Mac 时间准确、同一 Wi-Fi，再重新连接。"
    }
    if has(["cancelled", "canceled", "user cancelled"]) {
        return "这一步被取消了。下一步：准备好后重新点一次。"
    }
    if has(["already paired", "already connected"]) {
        return "已经连上了，不用重复操作。下一步：直接用投屏或发送功能。"
    }
    if has(["wrong password", "incorrect password", "authentication failed",
            "auth failed"]) {
        return "密码不对。下一步：核对热点名和密码（注意大小写），重新填再加入。"
    }
    if has(["no activities", "activity not found", "does not exist"]) {
        return "手机上打不开这个应用。下一步：确认应用没被禁用/卸载，解锁手机再试。"
    }
    // HTTP 状态码（同步通道/手机返回）
    for (code, text) in [
        ("401", "配对已失效。下一步：去「连接」页用 App 扫码重新配对。"),
        ("403", "手机拒绝了这次请求。下一步：在手机上点允许，或重新配对后再试。"),
        ("404", "手机上没有这个入口，多半是版本对不上。下一步：把手机 TwinLink 更新到最新版再试。"),
        ("408", "等手机确认超时。下一步：再点一次连接，并在手机上及时点允许。"),
        ("409", "手机正忙或已有请求在处理。下一步：等几秒再试。"),
        ("413", "文件太大了，手机收不下。下一步：换小一点的文件，或分批发送。"),
        ("500", "手机那边出错了。下一步：重启手机 TwinLink 后再试。"),
    ] where lower.contains("http \(code)") || lower.contains("http/\(code)")
        || lower == code {
        return text
    }
    // 已是人话中文且没有大段英文：原样保留（我们自己写的提示）。
    let cjkCount = s.unicodeScalars.filter {
        (0x4E00...0x9FFF).contains($0.value)
    }.count
    let asciiLetters = s.unicodeScalars.filter {
        (65...90).contains($0.value) || (97...122).contains($0.value)
    }.count
    if cjkCount >= 4 && asciiLetters <= cjkCount {
        return s
    }
    switch context {
    case .pair:
        return "配对没成功。下一步：核对地址、端口和配对码，手机配对弹窗别关；或刷新二维码重新扫。"
    case .connect:
        return "连接没成功。下一步：确认手机和 Mac 同一个 Wi-Fi、无线调试开着，点「重新连接」；还不行换一种连接方式。"
    case .discovery:
        return "自动发现没启动起来。下一步：确认「系统设置 > 隐私与安全性 > 本地网络」里本 App 已允许，或改用扫码连接。"
    case .mirror:
        return "投屏没启动起来。下一步：确认手机还连着（连接页投屏点是绿的），关掉旧投屏窗口再点开始投屏。"
    case .transfer:
        return "传输没成功。下一步：确认手机在线、空间够，再重新发送。"
    case .file:
        return "文件操作没成功。下一步：刷新列表确认手机在线，再试一次。"
    case .install:
        return "安装没成功。下一步：确认安装包完整、手机空间够、允许未知来源安装，再试一次。"
    case .hotspot:
        return "没能自动加入热点。下一步：点屏幕右上角 Wi-Fi 图标手动选这个热点，连上后回来点「我已连上，开始扫描」。"
    case .proxy:
        return "代理这一步没成功。下一步：确认代理软件开着、地址端口没填错，再试一次。"
    case .agent:
        return "Agent 服务没启动起来。下一步：重启本 App 再试；还不行看设置页 Agent 状态提示。"
    case .receiver:
        return "接收服务没启动起来，通知/剪贴板同步会受影响。下一步：重启本 App；还不行确认没有别的程序占着同一端口。"
    case .link:
        return "链接在手机打开失败。下一步：确认手机在线、浏览器可用，解锁手机再试。"
    case .sync:
        return "同步没成功。下一步：确认手机 TwinLink 开着、和 Mac 同一个 Wi-Fi，再试一次。"
    case .generic:
        return "这一步没成功。下一步：确认手机在线、和 Mac 同一个 Wi-Fi，再试一次。"
    }
}

/// 多开投屏上限（台）。
let MAX_MIRROR_COUNT = 4

/// 还能不能再开一台投屏（已在投屏的台数含正在开的这台时不重复计数）。
func canStartMirror(mirroringCount: Int, alreadyMirroring: Bool) -> Bool {
    alreadyMirroring || mirroringCount < MAX_MIRROR_COUNT
}

/// 多开自动降档：1 台用设定画质；2 台降一档；3 台及以上用流畅。
/// totalCount 是开完这台后的总台数。只影响新开的窗口，不重启已开的。
func effectiveMirrorQuality(base: String, totalCount: Int) -> String {
    if totalCount >= 3 { return "流畅" }
    if totalCount == 2 {
        return base == "清晰" ? "均衡" : "流畅"
    }
    return base
}

/// 设备列表一行：一台手机一条，投屏/同步/电量/当前/投屏中都标清。
struct DeviceRow: Equatable, Identifiable {
    var id: String
    var name: String
    var serial: String        // 投屏通道主 serial（没连上为空）
    var serials: [String] = []  // 同一台的全部 adb serial（主 serial 在首位）
    var host: String          // 同步通道地址（未知为空）
    var mirrorOn: Bool        // adb 已连
    var syncPaired: Bool      // 已配对伴侣
    var syncSeen: Bool        // 附近发现到了
    var syncReachable: Bool?  // 同步探活：nil 未知
    var battery: Int?
    var isCurrent: Bool
    var isMirroring: Bool
}

struct DeviceAdbInput: Equatable {
    var serial: String
    var model: String
    var battery: Int?
}

struct DevicePairedInput: Equatable {
    var host: String
    var name: String
}

extension DeviceRow {
    /// 这个 serial 是不是这台的（主 serial 或任一别名都算）。
    func matchesSerial(_ candidate: String) -> Bool {
        !candidate.isEmpty
            && (serial == candidate || serials.contains(candidate))
    }
}

/// 去重（老板真机：列表出现两个 V2506A，一台已连接、另一条
/// 未连接，是旧广播/旧配对残留）：已有同名已连接行时，隐藏
/// 同名未连接残留行，只显示一台。已连接不只看投屏：同步探活
/// 成功也算已连接（只连同步没投屏时旧广播同样要藏）。
/// 同步探活成功的同名行是真在用的另一台，保留；没有已连接行
/// 时不隐藏（未连接的台还要靠它点连接）。名字按广播去重键比
/// （「V2506A (2)」与「V2506A」算同一台）。
func hideStaleSameNameRows(_ rows: [DeviceRow]) -> [DeviceRow] {
    func isConnected(_ row: DeviceRow) -> Bool {
        row.mirrorOn || row.syncReachable == true
    }
    let connectedNames = Set(rows.filter(isConnected)
        .map { deviceBroadcastKey($0.name) }
        .filter { !$0.isEmpty })
    guard !connectedNames.isEmpty else { return rows }
    return rows.filter { row in
        isConnected(row)
            || !connectedNames.contains(deviceBroadcastKey(row.name))
    }
}

/// 合并 adb / 已配对 / 附近发现三份名单成设备列表（同一台只一行）。
/// adb 先按身份去重（mDNS+IP 双通道并一行，见 dedupeAdbDevices）；
/// 发现/配对先按 host 精确对，host 对不上再按归一化名字互含
/// （且该行 host 未知，防同型号另一台按名字误并）。
/// 投屏中/当前台：任一别名 serial 命中都算这台命中。
/// 当前台判定：serial 对上当前 serial 优先；否则 host 对上当前 host。
/// 已连接同名残留隐藏见 hideStaleSameNameRows。
/// 排序：投屏中置顶，其次当前台、投屏已连、同步可见，最后按名字。
func mergeDeviceRows(adb: [DeviceAdbInput],
                     paired: [DevicePairedInput],
                     discovered: [ScanDiscoveredInput],
                     mirroringSerials: Set<String>,
                     currentSerial: String,
                     currentHost: String,
                     syncReachableByHost: [String: Bool]) -> [DeviceRow] {
    var rows: [DeviceRow] = dedupeAdbDevices(
        adb.map { (serial: $0.serial, model: $0.model, battery: $0.battery) }
    ).map { device in
        DeviceRow(
            id: "adb:\(device.serial)",
            name: device.model.isEmpty ? device.serial : device.model,
            serial: device.serial,
            serials: device.serials,
            host: device.host,
            mirrorOn: true, syncPaired: false, syncSeen: false,
            syncReachable: nil, battery: device.battery,
            isCurrent: false,
            isMirroring: device.serials.contains {
                mirroringSerials.contains($0)
            })
    }
    func matchIndex(host: String, name: String) -> Int? {
        if let i = rows.firstIndex(where: {
            !host.isEmpty && $0.host == host
        }) { return i }
        let nameKey = normalizedDeviceName(name)
        return rows.firstIndex { row in
            guard row.host.isEmpty || row.host == host else { return false }
            let rowKey = normalizedDeviceName(row.name)
            return !nameKey.isEmpty && !rowKey.isEmpty
                && (rowKey.contains(nameKey) || nameKey.contains(rowKey))
        }
    }
    // 同名多条配对记录：有一条 host 对得上投屏/发现地址时，
    // 其余同名旧记录是换 IP 前的残留，丢掉只留对得上的那条；
    // 都对不上时全保留（还要靠它们点重新连接，不误藏）。
    let pairedKnownHosts = Set(rows.map { $0.host }
        .filter { !$0.isEmpty })
        .union(discovered.map { $0.host }.filter { !$0.isEmpty })
    var dedupedPaired: [DevicePairedInput] = []
    for phone in paired {
        let key = deviceBroadcastKey(phone.name)
        let groupHasKnown = !key.isEmpty && paired.contains {
            deviceBroadcastKey($0.name) == key
                && pairedKnownHosts.contains($0.host)
        }
        if groupHasKnown && !pairedKnownHosts.contains(phone.host) {
            continue
        }
        if groupHasKnown, dedupedPaired.contains(where: {
            deviceBroadcastKey($0.name) == key
        }) {
            continue
        }
        dedupedPaired.append(phone)
    }
    for phone in dedupedPaired {
        if let i = matchIndex(host: phone.host, name: phone.name) {
            rows[i].syncPaired = true
            if rows[i].host.isEmpty { rows[i].host = phone.host }
            if !phone.name.isEmpty { rows[i].name = phone.name }
        } else {
            rows.append(DeviceRow(
                id: "paired:\(phone.host)", name: phone.name,
                serial: "", host: phone.host,
                mirrorOn: false, syncPaired: true, syncSeen: false,
                syncReachable: nil, battery: nil,
                isCurrent: false, isMirroring: false))
        }
    }
    // 同一台手机多条广播（新旧 IP / 带冲突后缀）先收拢成一条，
    // 优先留 host 对得上已有行的那条，确保列表里只出现一台。
    let discoveredKnownHosts = Set(rows.map { $0.host }
        .filter { !$0.isEmpty })
    for phone in dedupeDiscoveredInputs(
        discovered, knownHosts: discoveredKnownHosts) {
        if let i = matchIndex(host: phone.host, name: phone.name) {
            rows[i].syncSeen = true
            if rows[i].host.isEmpty { rows[i].host = phone.host }
            if !phone.name.isEmpty { rows[i].name = phone.name }
        } else {
            rows.append(DeviceRow(
                id: "sync:\(phone.host.isEmpty ? phone.name : phone.host)",
                name: phone.name, serial: "", host: phone.host,
                mirrorOn: false, syncPaired: false, syncSeen: true,
                syncReachable: nil, battery: nil,
                isCurrent: false, isMirroring: false))
        }
    }
    for i in rows.indices where !rows[i].host.isEmpty {
        rows[i].syncReachable = syncReachableByHost[rows[i].host]
    }
    // 当前台：serial 优先，其次 host（且当前 serial 不在别的行上）
    var currentIndex: Int? = nil
    if !currentSerial.isEmpty {
        currentIndex = rows.firstIndex { $0.matchesSerial(currentSerial) }
    }
    if currentIndex == nil, !currentHost.isEmpty {
        currentIndex = rows.firstIndex { $0.host == currentHost }
    }
    if let i = currentIndex { rows[i].isCurrent = true }
    return hideStaleSameNameRows(rows).sorted { a, b in
        if a.isMirroring != b.isMirroring { return a.isMirroring }
        if a.isCurrent != b.isCurrent { return a.isCurrent }
        if a.mirrorOn != b.mirrorOn { return a.mirrorOn }
        let aSync = a.syncSeen || a.syncPaired
        let bSync = b.syncSeen || b.syncPaired
        if aSync != bSync { return aSync }
        return a.name < b.name
    }
}

// MARK: - TUN 必开场景：检测、区分挡路、直连规则（与 web/windows lib/proxy 同逻辑）
//
// 背景（2026-12-31 真机坑）：代理软件开 TUN/虚拟网卡时，局域网连接会被
// 绕走（adb connect 报 No route to host、配对 protocol fault），系统代理
// 绕过列表管不住 TUN——绕过列表齐全也照样连不上。另一坑是 macOS 本地
// 网络权限挡 adb（ping/nc 通、adb 不通）。两种挡路修法完全不同，诊断
// 必须分清：TUN 挡路靠在代理软件里加局域网直连规则（下面三份现成文本
// 一键复制），权限挡路靠去系统设置授权。本节全是纯函数：探针信号只读
// 采集（ifconfig/route get 查路由表，绝不 TCP 探测手机配对端口）。

/// TUN 探针信号（只读采集；nil 表示没查到/查不了，不下结论）。
struct TunProbe: Equatable {
    /// 虚拟网卡名（utun3 等），空数组=没检测到
    var tunInterfaces: [String] = []
    /// 到局域网（手机所在网段）的路由是否走虚拟网卡；nil=未知
    var lanRouteViaTun: Bool? = nil
    /// 局域网路由实际走的网卡名（人话展示用）
    var lanRouteInterface: String? = nil
    /// 默认路由是否走虚拟网卡（TUN 开着的旁证，本身不等于挡路）
    var defaultRouteViaTun: Bool? = nil
}

/// 挡路判定：ok 已连通 / tun 确定 TUN 挡 / tunLikely 很像 TUN 挡 /
/// localPermission 更像本地网络权限挡 / either 两者都可能（给先后顺序）/
/// unknown 没查到足够信号。
enum TunVerdict: Equatable {
    case ok, tun, tunLikely, localPermission, either, unknown
}

struct TunDiagnosisInput: Equatable {
    var probe: TunProbe?
    /// 已有手机连通（投屏通道通）
    var deviceConnected: Bool
    /// 局域网发现（mDNS/扫描）能否看到手机；nil=还没扫/未知
    var mdnsSeesPhone: Bool?
    /// 系统代理绕过列表是否已含全部局域网段；nil=未知
    var bypassComplete: Bool?
}

/// 区分 TUN 挡路 vs 本地网络权限挡路。判定顺序（证据强度从高到低）：
/// 1. 已连通 → ok（TUN 开着也不挡，或直连规则已生效）。
/// 2. 局域网路由明确走虚拟网卡 → tun（路由表实锤，权限再对也没用）。
/// 3. 有虚拟网卡 + 能发现手机但连不上 + 绕过列表已齐全 → tunLikely
///    （发现走组播能通、单播连接被绕走，且系统绕过列表已排除嫌疑）。
/// 4. 局域网路由明确走物理网卡（TUN 没绕局域网）却发现不了手机 →
///    localPermission（本地网络权限更可疑）。
/// 5. 没检测到虚拟网卡却发现不了手机 → localPermission（先查权限；
///    文案带条件：手机确实同 Wi-Fi 且无线调试开着时才成立）。
/// 6. 有虚拟网卡但路由未知、也发现不了手机 → either（先授权、再加规则）。
/// 其余信号不足 → unknown，只给排查顺序不乱下结论。
func classifyTunBlock(_ input: TunDiagnosisInput) -> TunVerdict {
    if input.deviceConnected { return .ok }
    guard let probe = input.probe else { return .unknown }
    let hasTun = !probe.tunInterfaces.isEmpty
    if probe.lanRouteViaTun == true { return .tun }
    if hasTun && input.mdnsSeesPhone == true && input.bypassComplete == true {
        return .tunLikely
    }
    if probe.lanRouteViaTun == false && input.mdnsSeesPhone == false {
        return .localPermission
    }
    if !hasTun && input.mdnsSeesPhone == false { return .localPermission }
    if hasTun && input.mdnsSeesPhone == false { return .either }
    if hasTun && input.mdnsSeesPhone == true { return .tunLikely }
    return .unknown
}

/// 本地网络权限那一步的人话（准确入口）。
let LOCAL_PERMISSION_STEP =
    "打开「系统设置 > 隐私与安全性 > 本地网络」，把 TwinLink 的开关打开"
    + "（列表里没有就先回 TwinLink 点一次「扫描手机」，系统会弹窗问，点允许）；"
    + "改完回 TwinLink 点「重新检测」"

/// 判定 → 诊断文案（人话：是什么挡路 + 下一步点哪里）与是否正常。
func tunDiagnosisText(verdict: TunVerdict,
                      input: TunDiagnosisInput) -> (ok: Bool, text: String) {
    let tunNames = input.probe?.tunInterfaces.joined(separator: "、")
    let names = (tunNames?.isEmpty == false) ? tunNames! : "虚拟网卡"
    switch verdict {
    case .ok:
        if let probe = input.probe, !probe.tunInterfaces.isEmpty {
            return (true, "虚拟网卡（\(names)）开着，但手机已连通 — TUN 没挡路，"
                    + "直连规则已生效或本来就不绕局域网，不用改")
        }
        return (true, "手机已连通，没被代理/TUN 挡路")
    case .tun:
        return (false, "是代理 TUN 挡路：去局域网的路由走的是虚拟网卡"
                + "（\(input.probe?.lanRouteInterface ?? names)），"
                + "系统代理绕过列表管不住它，补了也没用。下一步：不用关 TUN — "
                + "点下面「复制 Clash 规则」（Surge 选 Surge 版，其他软件选通用版），"
                + "按下面步骤粘进代理软件并重载，再回这里点「重新检测」")
    case .tunLikely:
        return (false, "很像代理 TUN 挡路：能发现手机却连不上，且系统代理绕过列表"
                + "已齐全（绕过列表管不住 TUN），虚拟网卡 \(names) 在运行。"
                + "下一步：不用关 TUN — 点下面「复制 Clash 规则」"
                + "（Surge 选 Surge 版，其他软件选通用版），按下面步骤粘进代理软件"
                + "并重载，再回这里点「重新检测」")
    case .localPermission:
        return (false, "更像 macOS 本地网络权限挡路（没查到 TUN 绕走局域网的证据；"
                + "这种挡路 ping 得通、就是连不上）。下一步：\(LOCAL_PERMISSION_STEP)。"
                + "若手机和电脑确实同一 Wi-Fi、无线调试开着还扫不到，"
                + "再按下面 TUN 步骤给代理软件加局域网直连规则")
    case .either:
        return (false, "虚拟网卡（\(names)）开着，但暂时分不清是 TUN 挡路还是"
                + "本地网络权限挡路。按顺序来：先\(LOCAL_PERMISSION_STEP)；"
                + "还扫不到手机，再点下面「复制 Clash 规则」按步骤给代理软件加"
                + "局域网直连规则，重载后回这里点「重新检测」")
    case .unknown:
        return (false, "还没查清是不是 TUN 挡路（探针信号不足）。下一步：确认手机与"
                + "电脑同一 Wi-Fi、无线调试开着，点「扫描手机」；扫得到却连不上，"
                + "多半是 TUN 挡路，按下面步骤加直连规则；扫不到先查本地网络权限")
    }
}

/// 局域网直连网段（私网三段 + 本机 + *.local），三份规则共用。
let LAN_DIRECT_CIDRS = ["192.168.0.0/16", "10.0.0.0/8",
                        "172.16.0.0/12", "127.0.0.0/8"]

/// Clash / Mihomo（含 Clash Verge、FlClash 等）直连规则。
/// 粘到配置的 rules: 下面、所有其他规则最前面（必须排在 MATCH 前面）；
/// 已有 rules: 就只粘带「-」的行，不要重复写 rules:。
let CLASH_LAN_RULES: String = (["rules:"]
    + LAN_DIRECT_CIDRS.map { "  - IP-CIDR,\($0),DIRECT,no-resolve" }
    + ["  - DOMAIN-SUFFIX,local,DIRECT", "  - DOMAIN,localhost,DIRECT"])
    .joined(separator: "\n")

/// Surge 直连规则：粘到配置 [Rule] 段最前面（排在 FINAL 前面）。
let SURGE_LAN_RULES: String = (["[Rule]"]
    + LAN_DIRECT_CIDRS.map { "IP-CIDR,\($0),DIRECT,no-resolve" }
    + ["DOMAIN-SUFFIX,local,DIRECT", "DOMAIN,localhost,DIRECT"])
    .joined(separator: "\n")

/// 通用版：一行一段，粘到其他代理软件的「绕过/直连/不走代理」列表里。
let GENERIC_LAN_RULES: String = (LAN_DIRECT_CIDRS + ["*.local", "localhost"])
    .joined(separator: "\n")

/// 三种规则格式（界面按钮逐个复制）。
let LAN_RULE_FORMATS: [(label: String, text: String)] = [
    ("复制 Clash 规则", CLASH_LAN_RULES),
    ("复制 Surge 规则", SURGE_LAN_RULES),
    ("复制通用版", GENERIC_LAN_RULES),
]

/// 小白步骤（诊断页直接展示；完整图文版见 docs/tun-guide.md）。
/// 每步说清点哪里、复制什么、粘到哪、怎么验证。
let TUN_GUIDE_STEPS: [String] = [
    "第 1 步：在 TwinLink 点「开始诊断」。如果提示「代理 TUN 挡路」，不用关 TUN，照下面加直连规则；如果提示「本地网络权限挡路」，先按那条提示去系统设置授权，不用加规则。",
    "第 2 步：看你用的代理软件点对应按钮复制规则：Clash / Clash Verge / FlClash 点「复制 Clash 规则」；Surge 点「复制 Surge 规则」；其他软件点「复制通用版」。",
    "第 3 步（Clash）：打开代理软件，进「配置/订阅」里你正在用的那份配置，点编辑（小铅笔图标）。找到 rules: 这一行，把复制的内容粘到它下面、所有规则的最前面。配置里已经有 rules: 的，只粘带「-」的那几行，不要再写一遍 rules:；没有 rules: 的整段粘在文件最后。粘完保存。",
    "第 3 步（Surge）：打开 Surge，进「配置」编辑正在用的配置，找到 [Rule] 段，把复制的规则粘到 [Rule] 下面最前面（排在 FINAL 前面；已有 [Rule] 就只粘规则行）。保存。",
    "第 3 步（其他软件）：打开代理软件设置，找「局域网直连 / 绕过代理 / 不走代理的地址」这类选项，把通用版一行一段粘进去，保存。找不到就找「规则」页，加一条「局域网网段 → 直连（DIRECT）」。",
    "第 4 步：让规则生效：Clash 保存后回到首页点一次「重新加载配置」（或切换一下配置再切回来）；Surge 保存后点「重载配置」。只保存不重载，规则不生效。",
    "第 5 步：回 TwinLink 点「重新检测」（或「扫描手机」）。能扫到手机、点连接能连上，就是通了；诊断里那条 TUN 提示会变成绿色。",
    "第 6 步：还不通就按顺序查：① 规则是不是粘在最前面（排在 MATCH/FINAL 后面等于没加）；② 保存后有没有重载；③ 手机和电脑是不是同一 Wi-Fi、手机 VPN 关没关；④ 诊断提示若变成「本地网络权限挡路」，去系统设置授权后再重新检测。",
]

/// 网卡名是不是虚拟网卡（TUN/VPN）：utun/tun/tap/wg 开头或名字带代理软件名。
func isTunInterfaceName(_ name: String) -> Bool {
    let n = name.trimmingCharacters(in: .whitespaces).lowercased()
    for prefix in ["utun", "tun", "tap", "wg"] where n.hasPrefix(prefix) {
        let rest = n.dropFirst(prefix.count)
        if rest.isEmpty || rest.allSatisfy({ $0.isNumber }) { return true }
    }
    return ["clash", "mihomo", "wintun", "wireguard", "surge", "sing-box",
            "tailscale", "zerotier", "openvpn"].contains { n.contains($0) }
}

/// ifconfig 解析出的一张网卡（只取第一个 IPv4）。
struct IfconfigInterface: Equatable {
    var name: String
    var ipv4: String?
    /// 点分十进制掩码（ifconfig 的 0xffffff00 已换算）
    var netmask: String?
}

/// 解析 macOS ifconfig 原文。
func parseIfconfig(_ text: String) -> [IfconfigInterface] {
    var interfaces: [IfconfigInterface] = []
    for line in text.split(separator: "\n", omittingEmptySubsequences: false) {
        let s = String(line)
        if !s.hasPrefix(" ") && !s.hasPrefix("\t"),
           let colon = s.firstIndex(of: ":"),
           s.contains("flags=") {
            interfaces.append(IfconfigInterface(
                name: String(s[..<colon]), ipv4: nil, netmask: nil))
            continue
        }
        // 真实 ifconfig 的 inet 行以 tab 缩进，只按空格切会得到 "\tinet"
        // 而非 "inet"（JS 版正则 ^\s+inet 无此问题），故空格/tab/CR 都作分隔符。
        let fields = s.split(whereSeparator: { " \t\r".contains($0) })
            .map(String.init)
        // utun 点对点写法：inet 198.18.0.1 --> 198.18.0.1 netmask 0xfffffffc
        if fields.count >= 4, fields[0] == "inet",
           let maskIndex = fields.firstIndex(of: "netmask"),
           maskIndex + 1 < fields.count,
           !interfaces.isEmpty, interfaces[interfaces.count - 1].ipv4 == nil {
            var mask = fields[maskIndex + 1]
            if mask.hasPrefix("0x"), let value = UInt32(mask.dropFirst(2), radix: 16) {
                mask = [24, 16, 8, 0].map { String((value >> UInt32($0)) & 0xff) }
                    .joined(separator: ".")
            }
            interfaces[interfaces.count - 1].ipv4 = fields[1]
            interfaces[interfaces.count - 1].netmask = mask
        }
    }
    return interfaces
}

func isPrivateIpv4(_ ip: String) -> Bool {
    let parts = ip.split(separator: ".").compactMap { Int($0) }
    guard parts.count == 4 else { return false }
    if parts[0] == 192 && parts[1] == 168 { return true }
    if parts[0] == 10 { return true }
    if parts[0] == 172 && (16...31).contains(parts[1]) { return true }
    return false
}

/// 局域网路由探针目标：物理网卡私网地址所在网段的网络地址+1
/// （与本机地址撞了就 +2）。只用来查路由表，不向它发包。
/// 没有物理私网地址返回 nil。
func lanProbeTarget(interfaces: [IfconfigInterface]) -> String? {
    for iface in interfaces {
        guard let ipv4 = iface.ipv4, let netmask = iface.netmask,
              !isTunInterfaceName(iface.name), isPrivateIpv4(ipv4)
        else { continue }
        let ip = ipv4.split(separator: ".").compactMap { Int($0) }
        let mask = netmask.split(separator: ".").compactMap { Int($0) }
        guard ip.count == 4, mask.count == 4 else { continue }
        var target = zip(ip, mask).map { $0 & $1 }
        target[3] += 1
        if target.map(String.init).joined(separator: ".") == ipv4 { target[3] += 1 }
        return target.map(String.init).joined(separator: ".")
    }
    return nil
}

/// 解析 `route -n get <ip>` 原文的出口网卡名，查不到 nil。
func parseRouteGetInterface(_ text: String) -> String? {
    for line in text.split(separator: "\n") {
        let s = String(line).trimmingCharacters(in: .whitespaces)
        if s.hasPrefix("interface:") {
            let name = s.dropFirst("interface:".count)
                .trimmingCharacters(in: .whitespaces)
            return name.isEmpty ? nil : name
        }
    }
    return nil
}

// MARK: - 自建投屏窗口纯逻辑

/// 画质档位 → server 参数（与经典模式同口径，均衡档略降码率保流畅）。
func nativeMirrorParams(quality: String) -> (maxSize: Int, bitRate: Int, maxFps: Int) {
    switch quality {
    case "流畅": return (1024, 2_000_000, 30)
    case "清晰": return (1920, 16_000_000, 60)
    default: return (1280, 6_000_000, 60)
    }
}

/// Annex-B → AVCC（4 字节长度前缀），供 CMSampleBuffer 使用。
func annexBToAVCC(_ data: Data) -> Data {
    var out = Data()
    var i = data.startIndex
    var starts: [(nalStart: Int, codeLen: Int)] = []
    while i + 3 <= data.endIndex {
        if data[i] == 0, data[i + 1] == 0, data[i + 2] == 1 {
            starts.append((i, 3)); i += 3
        } else if i + 4 <= data.endIndex,
                  data[i] == 0, data[i + 1] == 0, data[i + 2] == 0, data[i + 3] == 1 {
            starts.append((i, 4)); i += 4
        } else { i += 1 }
    }
    for (idx, s) in starts.enumerated() {
        let nalStart = s.nalStart + s.codeLen
        let nalEnd = idx + 1 < starts.count ? starts[idx + 1].nalStart : data.endIndex
        guard nalEnd > nalStart else { continue }
        var len = UInt32(nalEnd - nalStart).bigEndian
        withUnsafeBytes(of: &len) { out.append(contentsOf: $0) }
        out.append(data[nalStart..<nalEnd])
    }
    return out.isEmpty ? data : out
}

/// 从 config 包提取 SPS/PPS（Annex-B）。
func extractSPSPPS(_ data: Data) -> (sps: Data, pps: Data)? {
    var sps: Data? = nil
    var pps: Data? = nil
    var i = data.startIndex
    var starts: [(Int, Int)] = []
    while i + 3 <= data.endIndex {
        if data[i] == 0, data[i + 1] == 0, data[i + 2] == 1 {
            starts.append((i, 3)); i += 3
        } else if i + 4 <= data.endIndex,
                  data[i] == 0, data[i + 1] == 0, data[i + 2] == 0, data[i + 3] == 1 {
            starts.append((i, 4)); i += 4
        } else { i += 1 }
    }
    for (idx, s) in starts.enumerated() {
        let nalStart = s.0 + s.1
        let nalEnd = idx + 1 < starts.count ? starts[idx + 1].0 : data.endIndex
        guard nalEnd > nalStart else { continue }
        let nal = data[nalStart..<nalEnd]
        switch nal.first.map({ $0 & 0x1F }) {
        case 7: sps = Data(nal)
        case 8: pps = Data(nal)
        default: break
        }
    }
    if let sps, let pps { return (sps, pps) }
    return nil
}

/// Annex-B 载荷里有没有 IDR 关键帧（NAL type 5）。自建窗口录屏必须
/// 从关键帧开始写：中途点录屏时先到的 P 帧引用了文件外的参考帧，
/// 直接封装会收尾失败/花屏（2026-12-31 真机复现录屏收尾失败）。
func h264PayloadIsKeyframe(_ data: Data) -> Bool {
    var i = data.startIndex
    while i + 3 <= data.endIndex {
        if data[i] == 0, data[i + 1] == 0, data[i + 2] == 1 {
            let nal = i + 3
            if nal < data.endIndex, data[nal] & 0x1F == 5 { return true }
            i += 3
        } else if i + 4 <= data.endIndex,
                  data[i] == 0, data[i + 1] == 0, data[i + 2] == 0,
                  data[i + 3] == 1 {
            let nal = i + 4
            if nal < data.endIndex, data[nal] & 0x1F == 5 { return true }
            i += 4
        } else { i += 1 }
    }
    return false
}

