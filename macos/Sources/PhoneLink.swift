import SwiftUI
import AppKit
import UniformTypeIdentifiers
import Network
import CoreImage
import Vision

/// 工具路径：优先用 App 包内自带的 adb/scrcpy（Contents/Resources/tools/）。
/// 关键：macOS 本地网络权限按 App 身份判定，包外 adb 是独立二进制子进程，
/// 不继承 App 授权，连手机报 No route to host / 配对 protocol fault（2026-12-31 真机坑）。
/// 包内工具以 App 身份运行才拿得到授权。包内没有时回退 Homebrew（开发机）。
func bundledTool(_ name: String, fallback: String) -> String {
    if let res = Bundle.main.resourceURL {
        let p = res.appendingPathComponent("tools/\(name)").path
        if FileManager.default.isExecutableFile(atPath: p) { return p }
    }
    return fallback
}
let ADB = bundledTool("adb", fallback: "/opt/homebrew/bin/adb")
let SCRCPY = bundledTool("scrcpy", fallback: "/opt/homebrew/bin/scrcpy")
/// scrcpy-server 路径（包内优先），经 SCRCPY_SERVER_PATH 传给 scrcpy。
let SCRCPY_SERVER: String? = {
    guard let res = Bundle.main.resourceURL else { return nil }
    let p = res.appendingPathComponent("tools/scrcpy-server").path
    return FileManager.default.fileExists(atPath: p) ? p : nil
}()
let NETWORKSETUP = "/usr/sbin/networksetup"
let LAN_BYPASS = LAN_BYPASS_DEFAULT

/// timeout 非 nil 时超时杀掉子进程：adb connect 遇到解析不了的
/// mDNS 名/无路由地址会挂死，没超时自动重连整条链就堵死
/// （2026-12-31 真机：connect 进程挂了几分钟不返回）。
func runCmd(_ path: String, _ args: [String],
            timeout: TimeInterval? = nil) -> (Int32, String) {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: path)
    p.arguments = args
    var env = ProcessInfo.processInfo.environment
    env["PATH"] = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin"
    env["ADB"] = ADB
    if let srv = SCRCPY_SERVER { env["SCRCPY_SERVER_PATH"] = srv }
    p.environment = env
    let pipe = Pipe()
    p.standardOutput = pipe
    p.standardError = pipe
    do { try p.run() } catch { return (-1, "启动失败: \(error.localizedDescription)") }
    if let timeout {
        DispatchQueue.global().asyncAfter(deadline: .now() + timeout) {
            if p.isRunning { p.terminate() }
        }
    }
    let data = pipe.fileHandleForReading.readDataToEndOfFile()
    p.waitUntilExit()
    return (p.terminationStatus, String(data: data, encoding: .utf8) ?? "")
}

// MARK: - 二维码（Android 无线调试配对格式 WIFI:T:ADB;S:服务名;P:配对码;;）

func makeQRImage(_ payload: String) -> NSImage? {
    guard let filter = CIFilter(name: "CIQRCodeGenerator") else { return nil }
    filter.setValue(Data(payload.utf8), forKey: "inputMessage")
    filter.setValue("M", forKey: "inputCorrectionLevel")
    guard let out = filter.outputImage else { return nil }
    let scaled = out.transformed(by: CGAffineTransform(scaleX: 14, y: 14))
    let rep = NSCIImageRep(ciImage: scaled)
    let img = NSImage(size: rep.size)
    img.addRepresentation(rep)
    return img
}

func randomToken(_ n: Int) -> String {
    let chars = Array("abcdefghjkmnpqrstuvwxyz23456789")
    return String((0..<n).map { _ in chars.randomElement()! })
}

struct VisualEffectView: NSViewRepresentable {
    func makeNSView(context: Context) -> NSVisualEffectView {
        let v = NSVisualEffectView()
        v.material = .sidebar
        v.blendingMode = .behindWindow
        v.state = .active
        v.appearance = NSAppearance(named: .aqua)
        return v
    }
    func updateNSView(_ v: NSVisualEffectView, context: Context) {}
}

/// 连接页宫格里的五种方式（第 1 种「扫描手机」是顶部大卡主入口）。
enum ConnMode: String, CaseIterable {
    case nativeQR = "手机原生扫码"
    case appQR = "App 扫码"
    case code = "输入投屏码"
    case usb = "USB 插线"
    case hotspot = "热点直连"
    var icon: String {
        switch self {
        case .nativeQR: return "scan"
        case .appQR: return "qr"
        case .code: return "code"
        case .usb: return "usb"
        case .hotspot: return "hotspot"
        }
    }
    /// 管哪条通道（每格标注，两个扫码永不混称）。
    var channel: String {
        switch self {
        case .nativeQR: return "投屏"
        case .appQR: return "同步"
        case .code: return "投屏 · 同步备选"
        case .usb: return "投屏"
        case .hotspot: return "投屏 + 同步"
        }
    }
    /// 什么场景用（一句话）。
    var scene: String {
        switch self {
        case .nativeQR: return "首次无线投屏，手机系统扫电脑"
        case .appQR: return "首次同步配对，手机 App 扫电脑"
        case .code: return "扫不了码时，手输配对码"
        case .usb: return "无 Wi-Fi / 救急 / 首次授权"
        case .hotspot: return "无路由器、户外、出差时用"
        }
    }
}

struct DiagItem: Identifiable {
    let id = UUID()
    var ok: Bool
    var text: String
}

/// 自动检测到没装手机 App 时的安装提示（弹确认框，用户点了才装）。
struct CompanionInstallPrompt: Identifiable {
    var serial: String
    var model: String
    var keys: [String]
    var id: String { serial }
}

@MainActor
final class Model: ObservableObject {
    @Published var deviceSerial: String? = nil
    @Published var deviceModel: String = ""
    @Published var connType: String = ""
    @Published var unauthorized = false
    @Published var battery: Int? = nil
    @Published var storageUsedGB: Double? = nil
    @Published var storageTotalGB: Double? = nil
    @Published var logText: String = ""
    @Published var mirroring = false
    @Published var phoneFiles: [String] = []
    @Published var phoneDir = "/sdcard/Download"
    @Published var busy = false
    // v4 第一档功能
    @Published var quality: String = UserDefaults.standard.string(forKey: "quality") ?? "均衡"
    @Published var screenOff: Bool = UserDefaults.standard.bool(forKey: "screenOff")
    @Published var stayAwake: Bool = UserDefaults.standard.object(forKey: "stayAwake") as? Bool ?? true
    @Published var clipboardSync: Bool = UserDefaults.standard.object(forKey: "clipboardSync") as? Bool ?? true
    @Published var recording = false
    @Published var recordPath = ""
    @Published var apps: [PhoneApp] = []
    @Published var appsLoading = false
    @Published var fileEntries: [PhoneFile] = []
    @Published var selectedFiles: Set<String> = []
    @Published var albumEntries: [PhoneFile] = []
    @Published var albumLoading = false
    @Published var selectedAlbum: Set<String> = []
    @Published var thumbs: [String: NSImage] = [:]
    @Published var sendText = ""
    @Published var ringing = false
    @Published var agentStatus = ""
    @Published var agentToken = ""
    @Published var agentDir: String? = nil
    @Published var agentSkillPath: String? = nil
    @Published var agentServiceRunning = false

    // 扫码配对
    @Published var qrService = ""
    @Published var qrCode = ""
    @Published var qrImage: NSImage? = nil
    @Published var qrStatus = "点「刷新二维码」后，用手机扫码配对。"
    // 配对码手动
    @Published var pairAddress = ""
    @Published var pairCodeInput = ""
    @Published var connectAddress = ""
    @Published var pairStatus = ""
    // 代理
    @Published var proxyDesc = "正在读取…"
    @Published var proxyOn = false
    @Published var bypassList: [String] = []
    @Published var bypassMissing: [String] = LAN_BYPASS
    @Published var proxyStatus = ""
    @Published var diagItems: [DiagItem] = []
    @Published var diagRunning = false

    // 体验优化：同步设置 / 伴侣配对 / 自动发现 / Toast / 多设备 / 引导
    @Published var settings: TwinSettings = Model.loadSettings()
    @Published var importantAppsText: String = ""
    @Published var pairedPhones: [PairedPhone] = Model.loadPairedPhones()
    @Published var currentPairedHost: String = UserDefaults.standard.string(forKey: "currentPairedHost") ?? ""
    @Published var discovered: [DiscoveredPhone] = []
    @Published var discoveryStatus: String = "正在找附近的手机…"
    @Published var connectingHost: String? = nil
    @Published var toasts: [ToastItem] = []
    @Published var latencyMs: Int? = nil
    @Published var adbDevices: [AdbDevice] = []
    @Published var selectedSerial: String = UserDefaults.standard.string(forKey: "selectedSerial") ?? ""
    @Published var mirroringSerials: Set<String> = []
    @Published var receiverStatus: String = "接收服务启动中…"
    @Published var showOnboarding: Bool = !UserDefaults.standard.bool(forKey: "hasOnboarded")
    // 伴侣配对：电脑显示二维码、手机扫码连电脑（与投屏扫码 qr* 区分）
    @Published var companionPairCode: String = ""
    @Published var companionPairImage: NSImage? = nil
    @Published var companionPairStatus: String =
        "点「生成配对二维码」，用手机 TwinLink 扫码配对（管通知/剪贴板同步）。"
    @Published var companionPairRemaining: Int = 0
    // 手输手机同步码（手机展示、电脑输入）
    @Published var syncCodePhoneIP: String = ""
    @Published var syncCodeInput: String = ""
    @Published var syncCodeStatus: String = ""

    // 第二批：按钮反馈 / 发送框回执与暂存 / 热点直连 / 用户代理配置
    @Published var busyTasks: [String: String] = [:]   // 任务键 -> 进行中文案
    @Published var progressLabel: String = ""          // 长任务进度（如 正在传 2/5）
    @Published var sendReceipts: [SendReceipt] = []
    @Published var pendingSends: [PendingSend] = Model.loadPendingSends()
    @Published var hotspotSSID: String = ""
    @Published var hotspotPassword: String = ""
    @Published var hotspotStatus: String = ""
    @Published var hotspotJoining = false
    @Published var proxyConfig: ProxyConfig = Model.loadProxyConfig()
    // 手机 App 下载：随包 APK 一键推送为主，下载二维码兜底（链接可配置）
    @Published var companionInstallStatus: String = ""
    /// 自动检测结果：nil 还没查 / true 已装 / false 没装（当前台）。
    @Published var companionInstalled: Bool? = nil
    /// 没装时的安装提示（非 nil 弹确认框，一键推送需用户确认）。
    @Published var companionPrompt: CompanionInstallPrompt? = nil
    /// 装好后引导补同步：界面收到后切连接页「App 扫码」。
    @Published var pendingGuideSync: Bool = false
    /// 已提示过的手机身份键（同台只提示一次，手动卡片一直在）。
    var companionPromptedKeys: Set<String> = []
    var companionCheckInFlight: Set<String> = []
    @Published var companionDownloadURL: String =
        UserDefaults.standard.string(forKey: "companionDownloadURL")
        ?? "https://twinlink.example.com/download"
    var companionDownloadQR: NSImage? { makeQRImage(companionDownloadURL) }
    func saveCompanionDownloadURL() {
        UserDefaults.standard.set(companionDownloadURL,
                                  forKey: "companionDownloadURL")
    }
    /// 投屏通道已通时一键推送安装随包 APK（签名不一致先卸载重装）。
    /// serial 不传用当前台；提示框确认时传提示那台的 serial。
    func installCompanionAPK(serial targetSerial: String? = nil) {
        guard let serial = targetSerial ?? deviceSerial else {
            companionInstallStatus = "先连上投屏通道，再一键安装手机 App。"
            return
        }
        guard let res = Bundle.main.resourceURL,
              FileManager.default.fileExists(
                atPath: res.appendingPathComponent(
                    "TwinLink-companion.apk").path) else {
            companionInstallStatus = "随包 APK 不在，扫下面二维码下载安装。"
            return
        }
        let apk = res.appendingPathComponent("TwinLink-companion.apk").path
        companionInstallStatus = "正在推送安装到手机…"
        DispatchQueue.global().async {
            var out = runCmd(ADB, ["-s", serial, "install", "-r", apk])
            if out.1.contains("INSTALL_FAILED_UPDATE_INCOMPATIBLE") {
                _ = runCmd(ADB, ["-s", serial, "uninstall",
                                 "com.twinlink.companion"])
                out = runCmd(ADB, ["-s", serial, "install", apk])
            }
            DispatchQueue.main.async {
                if out.1.contains("Success") {
                    self.companionInstalled = true
                    self.companionInstallStatus =
                        "手机 App 装好了，打开它扫「App 扫码」配对同步。"
                    self.toast("手机 App 已安装，需手机 App 扫码连接同步")
                    // 引导补同步：界面切到连接页「App 扫码」出二维码
                    self.pendingGuideSync = true
                } else {
                    self.companionInstallStatus =
                        "没装上：手机上点允许安装后重试，或扫二维码下载。"
                }
            }
        }
    }
    /// 配对成功/新连上一台后自动检测手机 App 装没装：没装弹提示
    /// 一键推送安装（确认后才装），已装但同步没配引导补同步，
    /// 同步已配好或这台提示过就不打扰。以前只有手动按钮、没人触发，
    /// 扫码配对完 App 不会自己装进来——这就是补的触发点。
    func checkCompanionInstalled(serial: String, model: String) {
        let row = deviceRows.first { $0.matchesSerial(serial) }
        let rawHost = row?.host ?? serialHostPart(serial)
        let host = isPrivateLANHost(rawHost) ? rawHost : ""
        let keys = companionPromptKeys(
            serials: row?.serials ?? [serial], host: host)
        let syncPaired = row?.syncPaired
            ?? pairedPhones.contains { $0.phoneHost == host && !host.isEmpty }
        if syncPaired { companionInstalled = true; return }
        guard !keys.contains(where: companionPromptedKeys.contains),
              companionCheckInFlight.insert(serial).inserted else { return }
        DispatchQueue.global().async {
            let (rc, out) = runCmd(ADB, ["-s", serial, "shell", "pm",
                                         "list", "packages",
                                         COMPANION_PACKAGE])
            DispatchQueue.main.async {
                self.companionCheckInFlight.remove(serial)
                let installed: Bool? = rc == 0
                    ? companionPackageInstalled(fromPmList: out) : nil
                if let installed { self.companionInstalled = installed }
                let action = companionCheckAction(
                    installed: installed, syncPaired: syncPaired,
                    alreadyPrompted: keys.contains(
                        where: self.companionPromptedKeys.contains))
                switch action {
                case .none:
                    break
                case .promptInstall:
                    self.companionPromptedKeys.formUnion(keys)
                    self.companionInstallStatus =
                        "这台手机还没装手机 App，点「一键安装」推送随包 APK，装好再补同步。"
                    self.companionPrompt = CompanionInstallPrompt(
                        serial: serial,
                        model: model.isEmpty ? serial : model,
                        keys: keys)
                case .guideSync:
                    self.companionPromptedKeys.formUnion(keys)
                    self.companionInstallStatus =
                        "手机 App 已装，需手机 App 扫码连接同步（通知/剪贴板）：点状态条提示跳到「App 扫码」二维码。"
                    self.toast("手机 App 已装，需手机 App 扫码连接同步，点状态条提示去扫码")
                }
            }
        }
    }

    /// 提示框点「一键推送安装」：装提示那台（不一定是当前台）。
    func confirmCompanionInstall(_ prompt: CompanionInstallPrompt) {
        companionPrompt = nil
        installCompanionAPK(serial: prompt.serial)
    }

    /// 提示框点「稍后」：这台本次不再弹，连接页卡片还能手动装。
    func dismissCompanionPrompt(_ prompt: CompanionInstallPrompt) {
        companionPromptedKeys.formUnion(prompt.keys)
        companionPrompt = nil
        companionInstallStatus =
            "还没装手机 App，想装时在连接页「装手机 App」点一键安装。"
    }

    @Published var proxyPassword: String = ""
    @Published var proxyTestStatus: String = ""
    @Published var proxyTesting = false
    @Published var systemProxyCandidate: (type: String, host: String, port: Int)? = nil
    @Published var manualIP: String = ""
    // 第三批：多设备电量/同步探活（按 serial/host 分开记，互不冒充）
    @Published var batteryBySerial: [String: Int] = [:]
    /// 用户手动选了只有同步的台为当前时，轮询不自动切回别的投屏台。
    var suppressAutoSelectSerial: Bool =
        UserDefaults.standard.bool(forKey: "suppressAutoSelectSerial")
    @Published var syncReachableByHost: [String: Bool] = [:]

    var agentServiceProc: Process? = nil
    var scrcpyProc: Process? = nil
    var scrcpyProcs: [String: Process] = [:]
    var recordSerial: String? = nil
    var receiverListener: NWListener? = nil
    var twinBrowser: NWBrowser? = nil
    var discoveredEndpoints: [String: NWEndpoint] = [:]
    // 投屏一体控制：每台底栏+侧栏两条窄面板（键 serial），只贴
    // 窗口底边/右缘、不覆盖窗口本体；折叠状态全局记住
    var mirrorBarPanels: [String: MirrorBarPanels] = [:]
    var mirrorBarAnimateOnce = false
    var mirrorDragStart: [String: CGPoint] = [:]
    var mirrorDragWarned = false
    var mirrorBarFollowTimer: Timer? = nil
    /// 每台一体控制面板的实时布局（底栏+侧栏位置，界面据此绘制）。
    @Published var mirrorBarLayouts: [String: MirrorBarLayout] = [:]
    @Published var mirrorBarCollapsed: Bool =
        UserDefaults.standard.bool(forKey: "mirrorBarCollapsed")
    /// 自建投屏大窗口（原生解码一体窗口）；关掉回经典 scrcpy 窗口。
    /// 录屏同进程分流封装、截图取当前帧，不再切经典窗口。
    /// 用户选择：true=自建窗口（带组件/控制栏），
    /// false=原生窗口（不带组件控制栏）。默认自建。
    @Published var mirrorNativeWindow: Bool =
        UserDefaults.standard.object(forKey: "mirrorNativeWindow") as? Bool ?? true
    var nativeMirrorSessions: [String: MirrorNativeSession] = [:]
    var lastMirrorSettingsRestartAt: Date? = nil
    var keyMonitor: Any? = nil
    var globalKeyMonitor: Any? = nil
    var syncCheckInFlight: Set<String> = []
    var lastPasteboardChange: Int = NSPasteboard.general.changeCount
    /// 上次粘贴发送的剪贴板版本与时刻：发送框拦截与系统粘贴
    /// 命令可能对同一次 ⌘V 各触发一次，同版本 1 秒内只发一次。
    var lastPasteSend: (changeCount: Int, at: Date)? = nil
    var companionChallenge: DesktopPairingChallenge? = nil
    /// 上次因「进入 App 扫码区」自动刷新同步码的时刻（入口去重用）。
    var lastCompanionEntryRefreshAt: Date? = nil
    var companionPairTimer: Timer? = nil
    var reconnectAttempts: Int = 0
    var everConnected: Bool = false
    var manualDisconnect: Bool = false  // 用户点断开后抑制自动重连，直到再次手动连接
    /// 配对失效判定成立（mDNS 看得到、多次 connect 失败）：界面出
    /// 明确提示横幅，一键直达手机原生扫码二维码，连上/配对成功清除。
    @Published var pairingExpiredHint = false
    /// 自动重连状态文案（正在试哪个地址/几秒后重试），状态条展示。
    @Published var reconnectStatus = ""
    var autoReconnectInFlight = false
    var reconnectWorkItem: DispatchWorkItem? = nil
    var mdnsConnectFailures = 0
    var pairingExpiredToasted = false
    var lastAdbServerRestartAt: Date? = nil
    var connectBrowserArmed = false
    var lastBonjourConnectAddress = ""
    private var timer: Timer? = nil
    private var tick = 0
    private var pairBrowser: NWBrowser? = nil
    private var connectBrowser: NWBrowser? = nil
    private var pairingInProgress = false
    /// 各地址上次 connect 尝试时刻（冷却用，失败后冷却过可重试）。
    var attemptedConnects: [String: Date] = [:]

    var connected: Bool { deviceSerial != nil }
    var bypassOK: Bool { bypassMissing.isEmpty }

    init() {
        importantAppsText = settings.importantApps.joined(separator: ", ")
        clipboardSync = settings.clipboardDesktopToPhone && settings.clipboardPhoneToDesktop
        regenerateQR()
        if ProcessInfo.processInfo.environment["PHONELINK_PREVIEW"] != nil {
            proxyDesc = "代理开着 · 127.0.0.1:7897"
            proxyOn = true
            proxyConfig.enabled = true
            proxyConfig.host = "127.0.0.1"
            proxyConfig.port = 7897
            bypassList = ["127.0.0.1", "192.168.0.0/16", "10.0.0.0/8", "172.16.0.0/12", "localhost", "*.local", "<local>"]
            bypassMissing = []
            qrStatus = "等待手机扫码…"
            agentToken = "demo-token"
            agentServiceRunning = true
            diagItems = [
                DiagItem(ok: false, text: "adb 还没发现手机 — 开无线调试或插 USB 后再诊断"),
                DiagItem(ok: true, text: "代理绕过列表已含局域网段，局域网走直连"),
            ]
            // 离线预览样例（逐页截图核对按钮/文案挤压用，不连真手机）
            deviceSerial = "192.168.1.115:38183"
            deviceModel = "vivo Y500"
            connType = "Wi-Fi"
            battery = 82
            latencyMs = 18
            storageUsedGB = 64.2
            storageTotalGB = 256
            adbDevices = [AdbDevice(serial: "192.168.1.115:38183",
                                    model: "vivo Y500"),
                          AdbDevice(serial: "192.168.1.120:40211",
                                    model: "Pixel 8")]
            batteryBySerial = ["192.168.1.115:38183": 82,
                               "192.168.1.120:40211": 47]
            pairedPhones = [
                PairedPhone(token: "demo", phoneHost: "192.168.1.115",
                            phonePort: 49322, phoneName: "vivo Y500"),
                PairedPhone(token: "demo2", phoneHost: "192.168.1.130",
                            phonePort: 49322, phoneName: "备用机"),
            ]
            currentPairedHost = "192.168.1.115"
            selectedSerial = "192.168.1.115:38183"
            syncReachableByHost = ["192.168.1.115": true,
                                   "192.168.1.130": false]
            discovered = [DiscoveredPhone(name: "Pixel 8",
                                          host: "192.168.1.120", port: 49322)]
            mirroringSerials = ["192.168.1.115:38183"]
            mirroring = true
            // 补同步提示预览：PHONELINK_PREVIEW_SYNC_HINT=1 时当前台
            // 同步未配对，状态条/同步页出「需手机 App 扫码连接」提示
            if ProcessInfo.processInfo
                .environment["PHONELINK_PREVIEW_SYNC_HINT"] != nil {
                pairedPhones = []
                currentPairedHost = ""
                syncReachableByHost = [:]
            }
            discoveryStatus = "发现 1 台手机，点「连接」后在手机上确认。"
            logText = "[09:30:00] 手机已连接（Wi-Fi）：vivo Y500\n"
                + "[09:31:00] 投屏已启动（均衡画质）"
            apps = ["微信", "支付宝", "抖音", "小红书", "今日头条", "高德地图",
                    "哔哩哔哩", "淘宝"].enumerated().map {
                PhoneApp(pkg: "demo.app\($0.offset)", name: $0.element)
            }
            fileEntries = [
                PhoneFile(name: "工作汇报.pdf", isDir: false,
                          date: Date(), size: 2_400_000),
                PhoneFile(name: "照片备份.zip", isDir: false,
                          date: Date(), size: 58_000_000),
                PhoneFile(name: "文档", isDir: true, date: Date(), size: 0),
            ]
        }
    }

    func startPolling() {
        // 真机验收钩子：PHONELINK_NATIVE_MIRROR=<serial> 等自动
        // 重连连上后再开自建投屏（抢跑会因 serial 还不存在失败）。
        if let serial = ProcessInfo.processInfo
            .environment["PHONELINK_NATIVE_MIRROR"] {
            func waitAndLaunch(_ tries: Int) {
                DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
                    [weak self] in
                    guard let self = self else { return }
                    if self.connected {
                        // 等连接稳定（启动期 server 恢复会换 serial）
                        DispatchQueue.main.asyncAfter(
                            deadline: .now() + 12) { [weak self] in
                            guard let self = self,
                                  self.connected else { return }
                            let target = self.deviceSerial ?? serial
                            if self.mirrorNativeWindow {
                                self.launchNativeMirror(
                                    serial: target, quality: self.quality)
                            } else {
                                self.launchScrcpy(serial: target,
                                                  recordPath: nil)
                            }
                        }
                    } else if tries < 20 {
                        waitAndLaunch(tries + 1)
                    }
                }
            }
            waitAndLaunch(0)
        }
        loadProxyPasswordFromKeychain()
        startReceiver()
        startDiscovery()
        startConnectBrowser(armed: false)
        installShortcutMonitor()
        autoReconnect()
        scheduleAutoReconnect()
        refresh()
        refreshProxy()
        timer = Timer.scheduledTimer(withTimeInterval: 3, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.refresh() }
        }
    }

    /// 状态自动轮询（每 3 秒）：投屏通道 adb 设备/电量、同步通道探活、
    /// 附近发现兜底重启。界面状态点靠它自动刷新，不用手动点。
    func refresh() {
        tick += 1
        let detailTick = (tick % 5 == 1)
        let knownBatteries = batteryBySerial
        checkDesktopClipboard()
        if tick % 3 == 1 { checkSyncReachable() }
        // 发现兜底：两条通道没全通时每 30 秒重启一次附近发现，
        // 免得 NWBrowser 偶发停摆后一直扫不到。
        if tick % 10 == 0 && !(connected && !pairedPhones.isEmpty) {
            startDiscovery()
        }
        let preferred = selectedSerial
        let suppressAutoSelect = suppressAutoSelectSerial
        DispatchQueue.global().async {
            let (_, out) = runCmd(ADB, ["devices", "-l"])
            let all = parseAllDevicesOutput(out)
            let (_, _, unauth) = parseDevicesOutput(out)
            // 多设备：优先用户选中的那台（当前设备），不在列表里才取第一台；
            // 用户手动选了只有同步的台时不自动切回别的投屏台。
            let chosen = all.first(where: { $0.serial == preferred })
                ?? (suppressAutoSelect && preferred.isEmpty ? nil : all.first)
            let serial = chosen?.serial
            let model = chosen?.model ?? ""
            // 新出现的 serial 还没电量就立刻查：mDNS+IP 双通道去重
            // 靠型号+电量对上，不等下一个 15 秒轮次才合并成一行。
            let wantDetail = detailTick || all.contains {
                knownBatteries[$0.serial] == nil
            }
            var batteries: [String: Int] = [:]
            var usedGB: Double? = nil
            var totalGB: Double? = nil
            var latency: Int? = nil
            if wantDetail {
                // 每台电量分开查（最多 4 台，15 秒一轮）
                for device in all.prefix(MAX_MIRROR_COUNT) {
                    let (_, bout) = runCmd(ADB, ["-s", device.serial,
                                                 "shell", "dumpsys", "battery"])
                    if let level = batteryLevel(from: bout) {
                        batteries[device.serial] = level
                    }
                }
            }
            if let serial = serial, wantDetail {
                let (_, dout) = runCmd(ADB, ["-s", serial, "shell", "df", "-k", "/sdcard"])
                if let df = dfGB(from: dout) {
                    totalGB = df.totalGB
                    usedGB = df.usedGB
                }
                // 延迟估算：adb shell echo 往返耗时（无线时约等于链路延迟量级）
                let t0 = Date()
                let (rc, _) = runCmd(ADB, ["-s", serial, "shell", "echo", "ping"])
                if rc == 0 {
                    latency = Int(Date().timeIntervalSince(t0) * 1000)
                }
            }
            let foundBatteries = batteries
            Task { @MainActor in
                let wasConnected = self.connected
                let previousSerial = self.deviceSerial
                self.adbDevices = all.map { AdbDevice(serial: $0.serial, model: $0.model) }
                self.deviceSerial = serial
                self.deviceModel = model
                self.unauthorized = unauth && serial == nil
                if !foundBatteries.isEmpty {
                    for (srl, level) in foundBatteries {
                        self.batteryBySerial[srl] = level
                    }
                }
                // 掉线的台电量清掉，不留旧数冒充
                let onlineSerials = Set(all.map { $0.serial })
                self.batteryBySerial = self.batteryBySerial
                    .filter { onlineSerials.contains($0.key) }
                if let serial = serial {
                    // 选中台已掉线/端口轮换时对齐到实际连上的台，
                    // 防 selectedSerial 停在死端口（2026-12-31 复测：
                    // lastSerial 已更新 46467，selectedSerial 仍 40553）。
                    if !self.suppressAutoSelectSerial,
                       self.selectedSerial != serial,
                       !onlineSerials.contains(self.selectedSerial) {
                        self.selectedSerial = serial
                        UserDefaults.standard.set(serial,
                                                  forKey: "selectedSerial")
                    }
                    self.connType = connectionTypeName(forSerial: serial)
                    self.battery = self.batteryBySerial[serial] ?? self.battery
                    if latency != nil { self.latencyMs = latency }
                    if usedGB != nil { self.storageUsedGB = usedGB; self.storageTotalGB = totalGB }
                    self.rememberDevice()
                    // 当前设备对齐：投屏这台若已配对同步，同步也切到它，
                    // 防投屏 A 台、发送却发到 B 台。
                    let host = serialHostPart(serial)
                    if self.pairedPhones.contains(where: { $0.phoneHost == host }),
                       self.currentPairedHost != host {
                        self.currentPairedHost = host
                        self.persistPairedPhones()
                    }
                    if !wasConnected || previousSerial != serial {
                        self.everConnected = true
                        self.manualDisconnect = false
                        self.reconnectAttempts = 0
                        self.mdnsConnectFailures = 0
                        self.pairingExpiredHint = false
                        self.pairingExpiredToasted = false
                        self.reconnectStatus = ""
                        self.attemptedConnects = [:]
                        self.cancelScheduledReconnect()
                        let name = model.isEmpty ? serial : model
                        self.toast(wasConnected ? "当前设备已切换到 \(name)"
                                                : "手机已连接（\(self.connType)）：\(name)")
                        self.notifyIfBackground(title: "手机已连接",
                                                body: "\(name)（\(self.connType)），投屏和发送都可用了。")
                        self.flushPendingSends()
                        self.refreshFileEntries()
                        if self.pairingInProgress || self.pairBrowser != nil {
                            self.qrStatus = "配对成功，手机已连接。"
                            self.pairStatus = "配对成功，手机已连接。"
                        }
                        self.stopBrowsers()
                        // 扫码配对成功/新连上一台：自动检测手机 App
                        // 装没装，没装弹一键推送安装提示（只提示一次）
                        self.checkCompanionInstalled(serial: serial,
                                                     model: model)
                    }
                } else {
                    self.battery = nil; self.storageUsedGB = nil; self.storageTotalGB = nil
                    self.latencyMs = nil
                    if wasConnected && self.manualDisconnect {
                        self.toast("已断开连接。想重连时在连接页点重新连接或重新扫码。")
                        self.cancelScheduledReconnect()
                    } else if wasConnected {
                        self.toast("手机已断开，正在自动重连…", ok: false)
                        self.notifyIfBackground(title: "手机已断开",
                                                body: "正在自动重连；发到手机的内容会先暂存，上线自动发。")
                        self.scheduleAutoReconnect()
                    } else if !self.manualDisconnect {
                        // 启动时就没连上也要周期重试（旧版只在掉线时
                        // 排重试，启动未连接后永远不再试）。排程幂等。
                        self.scheduleAutoReconnect()
                    }
                }
                // 清理已退出的投屏进程（多设备各一份，断一台不影响其他）
                for (srl, proc) in self.scrcpyProcs where !proc.isRunning {
                    self.scrcpyProcs.removeValue(forKey: srl)
                    self.mirroringSerials.remove(srl)
                    if self.recordSerial == srl {
                        self.recording = false
                        self.recordSerial = nil
                    }
                }
                self.syncMirrorState()
            }
        }
    }

    /// 同步通道探活：逐台已配对手机拉一次设置（带 token），
    /// 通不通分开记；状态点靠它区分在线/没响应，不拿配对记录冒充在线。
    func checkSyncReachable() {
        for phone in pairedPhones where !syncCheckInFlight.contains(phone.phoneHost) {
            syncCheckInFlight.insert(phone.phoneHost)
            httpRequest(method: "GET", host: phone.phoneHost,
                        port: phone.phonePort, path: "/v1/settings",
                        token: phone.token, body: nil,
                        timeout: 4) { [weak self] status, _, _ in
                guard let self = self else { return }
                self.syncCheckInFlight.remove(phone.phoneHost)
                let was = self.syncReachableByHost[phone.phoneHost]
                let now = status == 200
                self.syncReachableByHost[phone.phoneHost] = now
                if was == false && now {
                    self.log("\(phone.phoneName) 同步通道恢复在线。")
                    self.flushPendingSends()
                } else if was == true && !now {
                    self.log("\(phone.phoneName) 同步未连接：确认手机 TwinLink 开着、同 Wi-Fi。")
                }
            }
        }
        // 已移除配对的探活结果清掉
        let pairedHosts = Set(pairedPhones.map { $0.phoneHost })
        syncReachableByHost = syncReachableByHost
            .filter { pairedHosts.contains($0.key) }
    }

    func log(_ s: String) {
        let t = DateFormatter.localizedString(from: Date(), dateStyle: .none, timeStyle: .medium)
        logText = "[\(t)] \(s)\n" + logText
        // 同步落文件日志，连接问题可事后排查（不含 token/配对码）
        let line = "[\(t)] \(s)\n"
        DispatchQueue.global(qos: .utility).async {
            let url = FileManager.default.homeDirectoryForCurrentUser
                .appendingPathComponent("Library/Logs/TwinLink.log")
            if let handle = try? FileHandle(forWritingTo: url) {
                handle.seekToEndOfFile()
                handle.write(Data(line.utf8))
                try? handle.close()
            } else {
                try? line.write(to: url, atomically: true,
                                encoding: .utf8)
            }
        }
    }

    // MARK: 扫码配对

    func regenerateQR() {
        qrService = "adb-" + randomToken(6)
        qrCode = randomToken(8)
        qrImage = makeQRImage(qrPayload(service: qrService, code: qrCode))
    }

    func startQRPairing() {
        // 绝不 kill-server：杀 daemon 会打掉已有连接、清空 mDNS 缓存，
        // 重新发现要十几秒还带旧实例（2026-12-31 真机坑）。adb pair
        // 需要时自己会拉起 server；这里只确保 server 在跑。
        DispatchQueue.global().async {
            _ = runCmd(ADB, ["start-server"])
        }
        regenerateQR()
        pairingInProgress = false
        qrStatus = "等待手机扫码…（手机：开发者选项 > 无线调试 > 使用二维码配对设备）"
        log("扫码配对已就绪，等待手机扫码。")
        pairBrowser?.cancel()
        let browser = NWBrowser(for: .bonjour(type: "_adb-tls-pairing._tcp", domain: nil), using: NWParameters())
        pairBrowser = browser
        let wantService = qrService
        let code = qrCode
        browser.browseResultsChangedHandler = { [weak self] results, _ in
            for result in results {
                if case let .service(name, _, _, _) = result.endpoint,
                   name == wantService || name.hasPrefix(wantService) {
                    Task { @MainActor in self?.resolveAndPair(serviceName: name, code: code) }
                }
            }
        }
        browser.stateUpdateHandler = { [weak self] state in
            if case .failed(let err) = state {
                Task { @MainActor in
                    self?.qrStatus = humanErrorText(err.localizedDescription, context: .discovery)
                }
            }
        }
        browser.start(queue: .main)
    }

    func stopBrowsers() {
        pairBrowser?.cancel(); pairBrowser = nil
        connectBrowser?.cancel(); connectBrowser = nil
        pairingInProgress = false
    }

    func resolveEndpoint(_ endpoint: NWEndpoint, done: @escaping @MainActor (String?) -> Void) {
        // 强制 IPv4：NWConnection 默认常选 fe80:: 链路本地 IPv6，剥掉 %en0
        // 作用域后地址不可路由（2026-12-31 真机：伴侣连接秒失败、adb 同理）。
        // 局域网 IPv4 是投屏/同步两条通道的共同可用地址。
        let params = NWParameters.tcp
        if let ip = params.defaultProtocolStack.internetProtocol
            as? NWProtocolIP.Options {
            ip.version = .v4
        }
        let conn = NWConnection(to: endpoint, using: params)
        final class Once: @unchecked Sendable {
            private let lock = NSLock()
            private var doneFlag = false
            func claim() -> Bool {
                lock.lock(); defer { lock.unlock() }
                if doneFlag { return false }
                doneFlag = true; return true
            }
        }
        let once = Once()
        conn.stateUpdateHandler = { state in
            switch state {
            case .ready:
                var addr: String? = nil
                if let remote = conn.currentPath?.remoteEndpoint,
                   case let .hostPort(host, port) = remote {
                    let h = "\(host)".replacingOccurrences(of: "%en0", with: "")
                    addr = h.contains(":") ? "[\(h)]:\(port.rawValue)" : "\(h):\(port.rawValue)"
                }
                if once.claim() { conn.cancel(); Task { @MainActor in done(addr) } }
            case .failed, .cancelled:
                if once.claim() { Task { @MainActor in done(nil) } }
            default: break
            }
        }
        conn.start(queue: .global())
        DispatchQueue.global().asyncAfter(deadline: .now() + 8) {
            if once.claim() { conn.cancel(); Task { @MainActor in done(nil) } }
        }
    }

    /// 确保 adb server 在跑。绝不 kill-server（打掉连接+清 mDNS 缓存，
    /// 2026-12-31 真机坑）；包内 adb 以 App 身份运行拿本地网络授权，
    /// server 已在跑时 start-server 是无害空操作。
    func ensureAdbServerOwned() {
        _ = runCmd(ADB, ["start-server"])
    }

    private func resolveAndPair(serviceName: String, code: String) {
        if pairingInProgress { return }
        pairingInProgress = true
        qrStatus = "手机已扫码，正在配对…"
        DispatchQueue.global().async { [weak self] in
            // 地址从 adb mdns services 拿，绝不 TCP 探测 pairing 端口（一次性握手会被吃掉）
            var addr: String? = nil
            for _ in 0..<20 {
                let (_, out) = runCmd(ADB, ["mdns", "services"], timeout: 5)
                addr = adbMdnsAddresses(from: out, serviceType: "_adb-tls-pairing._tcp",
                                        serviceName: serviceName).first
                if addr != nil { break }
                Thread.sleep(forTimeInterval: 0.5)
            }
            guard let addr = addr else {
                Task { @MainActor in
                    self?.pairingInProgress = false
                    self?.qrStatus = "找到手机但没拿到配对地址，请刷新二维码再扫一次，或改用配对码。"
                }
                return
            }
            let (rc, out) = runCmd(ADB, ["pair", addr, code], timeout: 20)
            Task { @MainActor in
                guard let self = self else { return }
                self.pairingInProgress = false
                if pairSucceeded(rc: rc, out: out) {
                    self.mdnsConnectFailures = 0
                    self.pairingExpiredHint = false
                    self.pairingExpiredToasted = false
                    self.attemptedConnects = [:]
                    self.qrStatus = "配对成功，正在等手机连接…"
                    self.log("扫码配对成功（\(addr)），等待连接。")
                    self.pairBrowser?.cancel(); self.pairBrowser = nil
                    self.startConnectBrowser()
                    self.refresh()
                } else {
                    self.qrStatus = pairFailureText(out)
                    self.log("扫码配对失败：\(pairFailureText(out))")
                }
            }
        }
    }

    // 配对成功后浏览 _adb-tls-connect._tcp 并主动 adb connect。
    // 浏览器不设 90 秒过期：旧版过期后同一地址又被 attempted 挡住，
    // 双重失效后再也连不上；连上后 refresh 会 stopBrowsers。
    func startConnectBrowser(armed: Bool = true) {
        if armed { connectBrowserArmed = true }
        connectBrowser?.cancel()
        let browser = NWBrowser(for: .bonjour(type: "_adb-tls-connect._tcp", domain: nil), using: NWParameters())
        connectBrowser = browser
        browser.browseResultsChangedHandler = { [weak self] results, _ in
            for result in results {
                let endpoint = result.endpoint
                Task { @MainActor in self?.tryConnect(endpoint: endpoint) }
            }
        }
        browser.start(queue: .main)
    }

    private func tryConnect(endpoint: NWEndpoint) {
        if connected { stopBrowsers(); return }
        if manualDisconnect { return }
        // 无历史且没刚配对过：不乱连附近陌生手机
        guard hasReconnectHistory || connectBrowserArmed else { return }
        // 地址双路拿：adb mdns services 当前广播 + 系统 Bonjour
        // 解析 NWBrowser 端点。代理 TUN 环境下 adb server 自带
        // mDNS 经常查不到（真机：dns-sd 看得到、adb mdns 空），
        // 只靠 adb mdns 自动重连永远拿不到当前端口。解析的是
        // connect 端口（不是一次性 pairing 端口），TCP 探活无害。
        // 失败进冷却，冷却过后浏览器回调/周期重试还能再试。
        resolveEndpoint(endpoint) { [weak self] addr in
            guard let self = self, !self.connected,
                  !self.manualDisconnect else { return }
            DispatchQueue.global().async { [weak self] in
                let (_, out) = runCmd(ADB, ["mdns", "services"],
                                      timeout: 5)
                var addrs = adbMdnsAddresses(
                    from: out, serviceType: "_adb-tls-connect._tcp")
                if let addr, isUsableConnectAddress(addr),
                   !addrs.contains(addr) {
                    addrs.append(addr)
                }
                addrs = addrs.filter(isUsableConnectAddress)
                guard !addrs.isEmpty else { return }
                let found = addrs
                Task { @MainActor in
                    if let ipv4 = found.first(where: {
                        !$0.contains("[")
                    }) {
                        self?.lastBonjourConnectAddress = ipv4
                    }
                    self?.attemptAdbConnect(
                        addresses: found,
                        mdnsAddresses: Set(found))
                }
            }
        }
    }

    // MARK: 配对码手动连接

    func manualPair() {
        let addr = pairAddress.trimmingCharacters(in: .whitespaces)
        let code = pairCodeInput.trimmingCharacters(in: .whitespaces)
        let connAddr = connectAddress.trimmingCharacters(in: .whitespaces)
        guard addr.contains(":"), !code.isEmpty else {
            pairStatus = "先填手机显示的 IP 地址和端口、6 位配对码。"
            return
        }
        guard beginTask("pair", "正在配对…") else { return }
        pairStatus = "正在配对…"
        DispatchQueue.global().async {
            let (rc, out) = runCmd(ADB, ["pair", addr, code], timeout: 20)
            Task { @MainActor in
                self.endTask("pair")
                if pairSucceeded(rc: rc, out: out) {
                    self.mdnsConnectFailures = 0
                    self.pairingExpiredHint = false
                    self.pairingExpiredToasted = false
                    self.attemptedConnects = [:]
                    self.pairStatus = "配对成功，正在连接…"
                    self.log("配对码配对成功（\(addr)）。")
                    if !connAddr.isEmpty {
                        DispatchQueue.global().async {
                            let (_, cout) = runCmd(ADB, ["connect", connAddr], timeout: 10)
                            Task { @MainActor in
                                self.log(cout.lowercased().contains("connected")
                                ? "已连接手机 \(connAddr)。" : "连接手机没成功：\(humanErrorText(cout, context: .connect))")
                                self.refresh()
                            }
                        }
                    } else {
                        self.startConnectBrowser()
                    }
                    self.refresh()
                } else {
                    self.pairStatus = pairFailureText(out) + "核对地址、端口和配对码，手机配对弹窗别关。"
                    self.log("配对码配对失败：\(pairFailureText(out))")
                }
            }
        }
    }

    // MARK: 代理

    func refreshProxy() {
        DispatchQueue.global().async {
            func parseProxy(_ args: [String]) -> (Bool, String) {
                let (_, out) = runCmd(NETWORKSETUP, args)
                let parsed = parseProxyOutput(out)
                return (parsed.enabled, parsed.address)
            }
            let (webOn, webAddr) = parseProxy(["-getwebproxy", "Wi-Fi"])
            let (socksOn, socksAddr) = parseProxy(["-getsocksfirewallproxy", "Wi-Fi"])
            func candidate(_ type: String, _ addr: String)
                -> (type: String, host: String, port: Int)? {
                guard let idx = addr.lastIndex(of: ":"),
                      let port = Int(addr[addr.index(after: idx)...]),
                      idx > addr.startIndex else { return nil }
                return (type, String(addr[..<idx]), port)
            }
            let sysCandidate = webOn ? candidate("http", webAddr)
                : (socksOn ? candidate("socks5", socksAddr) : nil)
            let (_, bout) = runCmd(NETWORKSETUP, ["-getproxybypassdomains", "Wi-Fi"])
            let list = parseBypassList(bout)
            let missing = missingBypass(list: list, required: LAN_BYPASS)
            Task { @MainActor in
                self.proxyOn = webOn || socksOn
                if webOn { self.proxyDesc = "代理开着 · \(webAddr)" }
                else if socksOn { self.proxyDesc = "代理开着（SOCKS）· \(socksAddr)" }
                else { self.proxyDesc = "代理没开" }
                self.bypassList = list
                self.bypassMissing = missing
                self.systemProxyCandidate = sysCandidate
            }
        }
    }

    func applyLanBypass() {
        guard beginTask("bypass", "正在写入局域网直连…") else { return }
        proxyStatus = "正在把局域网段加进绕过列表…"
        let existing = bypassList
        DispatchQueue.global().async {
            let merged = mergeBypass(existing: existing, required: LAN_BYPASS)
            let (rc, out) = runCmd(NETWORKSETUP, ["-setproxybypassdomains", "Wi-Fi"] + merged)
            // 回读验证
            let (_, bout) = runCmd(NETWORKSETUP, ["-getproxybypassdomains", "Wi-Fi"])
            let list = parseBypassList(bout)
            let missing = missingBypass(list: list, required: LAN_BYPASS)
            Task { @MainActor in
                self.endTask("bypass")
                self.bypassList = list
                self.bypassMissing = missing
                if rc == 0 && missing.isEmpty {
                    self.proxyStatus = "已生效：局域网段都在绕过列表里，局域网走直连。"
                    self.log("局域网直连已设置并回读验证通过。")
                } else {
                    self.proxyStatus = "没改成功：\(humanErrorText(out, context: .proxy)) 改系统网络设置可能要管理员权限：去「系统设置 > 网络 > Wi-Fi > 详细信息 > 代理」手动把局域网段加进绕过列表。"
                    self.log("局域网直连设置失败：\(humanErrorText(out, context: .proxy))")
                }
            }
        }
    }

    func runDiagnostics() {
        guard beginTask("diag", "正在诊断连接…") else { return }
        diagRunning = true
        diagItems = []
        DispatchQueue.global().async {
            var items: [DiagItem] = []
            let (_, dout) = runCmd(ADB, ["devices", "-l"])
            let (hasDevice, hasUnauth) = devicePresence(in: dout)
            if hasDevice {
                items.append(DiagItem(ok: true, text: "adb 已发现手机并连接正常"))
            } else if hasUnauth {
                items.append(DiagItem(ok: false, text: "手机已插上但未授权 — 在手机上点「允许 USB 调试」"))
            } else {
                items.append(DiagItem(ok: false, text: "adb 还没发现手机 — 开无线调试扫码/配对，或插 USB 数据线"))
            }
            let (_, mout) = runCmd(ADB, ["mdns", "services"])
            if mout.contains("_adb-tls-connect") || mout.contains("_adb-tls-pairing") {
                items.append(DiagItem(ok: true, text: "局域网发现（mDNS）能看到手机的无线调试服务"))
            } else {
                items.append(DiagItem(ok: false, text: "局域网发现（mDNS）没看到手机 — 确认同 Wi-Fi、无线调试开着；开着代理时先点「局域网直连」"))
            }
            let (_, bout) = runCmd(NETWORKSETUP, ["-getproxybypassdomains", "Wi-Fi"])
            let list = parseBypassList(bout)
            let missing = missingBypass(list: list, required: LAN_BYPASS)
            if missing.isEmpty {
                items.append(DiagItem(ok: true, text: "代理绕过列表已含局域网段，局域网走直连（注意：这管不住 TUN，见下一项）"))
            } else {
                items.append(DiagItem(ok: false, text: "代理绕过列表缺 \(missing.joined(separator: "、")) — 点上面「局域网直连」补上"))
            }
            // TUN 挡路 vs 本地网络权限挡路：只读探针（ifconfig + route get
            // 查路由表，不发包、绝不探测手机配对端口），判定走纯逻辑。
            let mdnsSees = mout.contains("_adb-tls-connect")
                || mout.contains("_adb-tls-pairing")
            let tunInput = TunDiagnosisInput(
                probe: Self.tunProbe(),
                deviceConnected: hasDevice,
                mdnsSeesPhone: mdnsSees,
                bypassComplete: missing.isEmpty)
            let tunItem = tunDiagnosisText(
                verdict: classifyTunBlock(tunInput), input: tunInput)
            items.append(DiagItem(ok: tunItem.ok, text: tunItem.text))
            Task { @MainActor in
                self.endTask("diag")
                self.diagItems = items
                self.diagRunning = false
                self.refreshProxy()
                self.log("连接诊断完成：\(items.filter { $0.ok }.count)/\(items.count) 项正常。")
            }
        }
    }

    /// TUN 探针（只读）：ifconfig 列虚拟网卡，route get 查局域网路由
    /// 走哪张卡。route get 只查路由表不发包；绝不 TCP 探测手机端口
    /// （一次性配对握手会被探测吃掉）。查不到返回 nil，诊断如实说
    /// 信号不足，不编造「没 TUN」。
    nonisolated static func tunProbe() -> TunProbe? {
        let (rc, ifout) = runCmd("/sbin/ifconfig", [])
        guard rc == 0 else { return nil }
        let interfaces = parseIfconfig(ifout)
        var probe = TunProbe()
        probe.tunInterfaces = interfaces
            .filter { $0.ipv4 != nil && isTunInterfaceName($0.name) }
            .map { $0.name }
        if let target = lanProbeTarget(interfaces: interfaces) {
            let (rrc, rout) = runCmd("/sbin/route", ["-n", "get", target])
            if rrc == 0, let iface = parseRouteGetInterface(rout) {
                probe.lanRouteInterface = iface
                probe.lanRouteViaTun = isTunInterfaceName(iface)
            }
        }
        // 公网地址只查路由表：默认出口是不是虚拟网卡（旁证）。
        let (prc, pout) = runCmd("/sbin/route", ["-n", "get", "223.5.5.5"])
        if prc == 0, let iface = parseRouteGetInterface(pout) {
            probe.defaultRouteViaTun = isTunInterfaceName(iface)
        }
        return probe
    }

    /// 一键复制局域网直连规则（Clash/Surge/通用版），粘进代理软件用。
    func copyLanRules(label: String, text: String) {
        let pb = NSPasteboard.general
        pb.clearContents()
        pb.setString(text, forType: .string)
        toast("已复制\(label.replacingOccurrences(of: "复制", with: ""))，去代理软件粘到规则最前面，保存并重载后回这里点「重新检测」")
        log("局域网直连规则已复制（\(label)）。")
    }

    // MARK: 投屏 / 文件 / 截图

    func startMirror() {
        if mirroring { toast("投屏已经开着了，不用重复点。"); return }
        launchScrcpy(recordPath: nil)
    }

    func stopMirror() {
        guard let serial = deviceSerial else { return }
        stopMirror(serial: serial)
    }

    /// 全部断开投屏（连接页按钮）：停全部投屏、adb disconnect 全部无线
    /// 设备，并抑制自动重连。同步配对记录保留（移除配对在设备行单独点）。
    func disconnectAll() {
        manualDisconnect = true
        cancelScheduledReconnect()
        reconnectStatus = ""
        for serial in Array(scrcpyProcs.keys) { stopMirror(serial: serial) }
        for serial in Array(nativeMirrorSessions.keys) { stopMirror(serial: serial) }
        let serials = adbDevices.map { $0.serial }
        DispatchQueue.global().async {
            for s in serials where s.contains(":") || s.contains("_adb-tls") {
                _ = runCmd(ADB, ["disconnect", s])
            }
            _ = runCmd(ADB, ["disconnect"])
            Task { @MainActor in
                self.refresh()
                self.toast("已断开全部投屏连接。想重连时点重新连接或重新扫码。")
            }
        }
    }

    /// 断开单台（设备行按钮）：只停这台的投屏 + adb disconnect 这台，
    /// 其他台投屏/同步不受影响。只有同步配对、没投屏的台点断开 = 移除配对。
    func disconnectDevice(_ row: DeviceRow) {
        if !row.serial.isEmpty {
            // 同一台可能有 mDNS+IP 两条通道：投屏停哪条开的哪条，
            // disconnect 两条都断，只断主 serial 另一条还会留着。
            let aliases = row.serials.isEmpty ? [row.serial] : row.serials
            for alias in aliases where mirroringSerials.contains(alias) {
                stopMirror(serial: alias)
            }
            let name = row.name
            if row.isCurrent {
                manualDisconnect = true
                cancelScheduledReconnect()
                reconnectStatus = ""
            }
            let wireless = aliases.filter {
                $0.contains(":") || $0.contains("_adb-tls")
            }
            let isWireless = !wireless.isEmpty
            DispatchQueue.global().async {
                for alias in wireless {
                    _ = runCmd(ADB, ["disconnect", alias])
                }
                Task { @MainActor in
                    self.refresh()
                    if !isWireless {
                        self.toast("已停 \(name) 的投屏。USB 连接拔掉数据线才算断开。")
                    } else {
                        self.toast(row.syncPaired
                                   ? "已断开 \(name) 的投屏连接（同步配对还在，其他设备不受影响）。"
                                   : "已断开 \(name)（其他设备不受影响）。")
                    }
                }
            }
        } else if let phone = pairedPhones.first(where: {
            $0.phoneHost == row.host
        }) {
            removePaired(phone)
        }
    }

    /// 一键重新连接：附近发现 + 上次投屏设备 + 无线调试自动连接 +
    /// 当前同步设备探活，缺哪条补哪条，不用逐个找入口。
    func reconnectAll() {
        manualDisconnect = false
        suppressAutoSelectSerial = false
        UserDefaults.standard.set(false, forKey: "suppressAutoSelectSerial")
        reconnectAttempts = 0
        attemptedConnects = [:]
        startDiscovery()
        autoReconnect()
        if !connected { startConnectBrowser() }
        if let phone = currentPaired { reconnectPaired(phone) }
        checkSyncReachable()
        refresh()
        toast("正在重新连接：扫描附近手机并恢复两条通道…")
    }

    /// 设备列表（连接页顶部）：三份名单合并、投屏中置顶、当前台高亮。
    var deviceRows: [DeviceRow] {
        mergeDeviceRows(
            adb: adbDevices.map {
                DeviceAdbInput(serial: $0.serial, model: $0.model,
                               battery: batteryBySerial[$0.serial])
            },
            paired: pairedPhones.map {
                DevicePairedInput(host: $0.phoneHost, name: $0.phoneName)
            },
            discovered: discovered.map {
                ScanDiscoveredInput(name: $0.name, host: $0.host)
            },
            mirroringSerials: mirroringSerials,
            currentSerial: deviceSerial ?? selectedSerial,
            currentHost: currentPairedHost,
            syncReachableByHost: syncReachableByHost)
    }

    var currentDeviceRow: DeviceRow? {
        deviceRows.first(where: { $0.isCurrent })
    }

    /// 当前设备名（标题栏/状态条显示，防多台时误操作）。
    var currentDeviceName: String {
        if let row = currentDeviceRow { return row.name }
        if connected { return deviceModel.isEmpty ? "Android 手机" : deviceModel }
        if let phone = currentPaired { return phone.phoneName }
        return "未连接"
    }

    /// 当前设备的双通道状态（常驻状态条）。
    var channelState: ChannelState {
        let row = currentDeviceRow
        return makeChannelState(
            mirrorConnected: connected,
            connType: connType,
            unauthorized: unauthorized,
            syncPaired: row?.syncPaired ?? !pairedPhones.isEmpty,
            syncReachable: row?.syncReachable
                ?? currentPaired.flatMap { syncReachableByHost[$0.phoneHost] })
    }

    /// 切换当前设备：投屏/发送/同步从此都作用于这台。
    /// 旧台的应用/文件列表清掉，防止拿旧列表误操作新台。
    func selectDevice(_ row: DeviceRow) {
        if !row.serial.isEmpty {
            selectedSerial = row.serial
            UserDefaults.standard.set(row.serial, forKey: "selectedSerial")
            suppressAutoSelectSerial = false
            UserDefaults.standard.set(false,
                                      forKey: "suppressAutoSelectSerial")
            deviceSerial = row.serial
            deviceModel = adbDevices.first(where: {
                $0.serial == row.serial
            })?.model ?? row.name
            connType = connectionTypeName(forSerial: row.serial)
            battery = batteryBySerial[row.serial]
            manualDisconnect = false
        } else {
            // 只有同步的台设为当前：投屏通道记为未连（补投屏针对这台），
            // 轮询不自动切回别的投屏台，发送/同步作用于这台。
            selectedSerial = ""
            UserDefaults.standard.set("", forKey: "selectedSerial")
            suppressAutoSelectSerial = true
            UserDefaults.standard.set(true,
                                      forKey: "suppressAutoSelectSerial")
            deviceSerial = nil
            deviceModel = row.name
            connType = ""
            battery = nil
            latencyMs = nil
        }
        if !row.host.isEmpty,
           pairedPhones.contains(where: { $0.phoneHost == row.host }) {
            currentPairedHost = row.host
            persistPairedPhones()
        }
        apps = []
        fileEntries = []
        selectedFiles = []
        albumEntries = []
        selectedAlbum = []
        thumbs = [:]
        toast("当前设备：\(row.name)（投屏、发送、同步都作用于它）")
        refresh()
        refreshFileEntries()
    }

    func pushFiles(_ urls: [URL]) {
        guard let serial = deviceSerial else {
            for url in urls { queuePendingSend(kind: "file", payload: url.path,
                                               label: url.lastPathComponent) }
            return
        }
        guard beginTask("push", "正在传文件到手机…") else { return }
        busy = true
        DispatchQueue.global().async {
            for (i, u) in urls.enumerated() {
                Task { @MainActor in
                    self.progressLabel = "正在传到手机 Download：\(u.lastPathComponent)（\(i + 1)/\(urls.count)）"
                }
                let ok = self.pushVerified(
                    serial: serial, localPath: u.path,
                    remotePath: "/sdcard/Download/\(u.lastPathComponent)")
                Task { @MainActor in
                    if ok {
                        self.addReceipt("已收到：\(u.lastPathComponent) 已进手机 Download", ok: true)
                        self.toast("已传到手机 Download：\(u.lastPathComponent)")
                    } else {
                        self.addReceipt("没传成：\(u.lastPathComponent) 没传完整（已自动重试一次，手机上空文件已删）。下一步：确认手机在线、空间够后重新发送",
                                        ok: false)
                        self.toast("传输失败 \(u.lastPathComponent)：没传完整，已重试一次。下一步：确认手机在线后重新发送。",
                                   ok: false)
                    }
                }
            }
            Task { @MainActor in
                self.busy = false; self.progressLabel = ""; self.endTask("push")
                self.listPhoneFiles()
            }
        }
    }

    func listPhoneFiles() {
        guard let serial = deviceSerial else { phoneFiles = []; return }
        let dir = phoneDir
        DispatchQueue.global().async {
            let (_, out) = runCmd(ADB, ["-s", serial, "shell", "ls", "-1", dir])
            let files = out.split(separator: "\n").map(String.init)
                .filter { !$0.isEmpty && !$0.contains("No such") && !$0.contains("Permission denied") }
            Task { @MainActor in self.phoneFiles = files }
        }
    }

    func pullFile(_ name: String) {
        guard let serial = deviceSerial else { return }
        let dest = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Downloads").path
        let dir = phoneDir
        busy = true
        log("正在取 \(name) …")
        DispatchQueue.global().async {
            let ok = self.pullVerified(serial: serial,
                                       remotePath: "\(dir)/\(name)",
                                       localPath: dest + "/" + name)
            Task { @MainActor in
                self.busy = false
                if ok { self.toast("已取到 Mac 下载文件夹：\(name)") }
                else { self.toast("取文件失败 \(name)：没取完整（已自动重试一次，空文件已删）。下一步：确认手机在线后重新取。", ok: false) }
            }
        }
    }

    func screenshot(serial explicitSerial: String? = nil) {
        guard let serial = explicitSerial ?? deviceSerial else {
            toast("还没连上手机，没法截图。先去「连接」页连上手机。", ok: false); return
        }
        guard beginTask("screenshot", "正在截图…") else { return }
        let name = "手机截图-\(Int(Date().timeIntervalSince1970)).png"
        let dest = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Desktop/\(name)").path
        DispatchQueue.global().async {
            _ = runCmd(ADB, ["-s", serial, "shell", "screencap", "-p", "/sdcard/shot.png"])
            let ok = self.pullVerified(serial: serial,
                                       remotePath: "/sdcard/shot.png",
                                       localPath: dest)
            _ = runCmd(ADB, ["-s", serial, "shell", "rm", "/sdcard/shot.png"])
            Task { @MainActor in
                self.endTask("screenshot")
                self.toast(ok ? "截图已存到桌面：\(name)"
                              : "截图失败：手机可能锁屏了。解锁手机后再试一次。",
                           ok: ok)
            }
        }
    }
}

// MARK: - 界面（对标 AndroMeld 主窗口布局：浅色磨玻璃竖窗 / 大标题 / 胶囊页签 / 设备卡 / 功能卡片行）

let ink = Color(red: 0.13, green: 0.14, blue: 0.16)
let subInk = Color(red: 0.45, green: 0.47, blue: 0.50)
let accentGreen = Color(red: 0.16, green: 0.72, blue: 0.38)
let accentBlue = Color(red: 0.10, green: 0.45, blue: 0.95)
let accentRed = Color(red: 0.88, green: 0.26, blue: 0.24)

struct Card<Content: View>: View {
    var tint: Color = .white.opacity(0.62)
    @ViewBuilder var content: Content
    var body: some View {
        content
            .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
            .padding(14)
            .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
            .background(tint, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(Color.white.opacity(0.75), lineWidth: 1))
            .shadow(color: Color.black.opacity(0.05), radius: 6, y: 2)
    }
}

/// 按下态：轻微缩小 + 变淡，所有主要按钮统一用它（代替 .plain）。
struct PressableStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .contentShape(Rectangle())
            .opacity(configuration.isPressed ? 0.65 : 1)
            .scaleEffect(configuration.isPressed ? 0.96 : 1)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

/// 设备行按钮规格：主钮定宽 74、行高 28；断开收进「⋯」菜单（定宽 34），
/// 主钮+菜单整行 114，左右边缘齐平。
let deviceButtonWidth: CGFloat = 74
let deviceButtonHeight: CGFloat = 32

struct PillButton: View {
    var title: String
    /// 胶囊总最小宽度（含左右内边距），文字居中。
    var minWidth: CGFloat? = nil
    /// 定宽（总宽含内边距）：设备行网格每格同宽，不随文案长短变化。
    var fixedWidth: CGFloat? = nil
    /// 铺满所在格（网格/等分行用）：同行每格等宽等高。
    var fillWidth: Bool = false
    var color: Color = accentGreen
    /// 中性次级钮：黑 6% 底 + ink 字（简约化：一卡一彩色主钮，其余中性）。
    var neutral: Bool = false
    var enabled: Bool = true
    /// 执行中：转圈 + 禁用，防重复点。
    var busy: Bool = false
    var action: () -> Void
    var body: some View {
        Button(action: action) {
            HStack(spacing: 5) {
                if busy { ProgressView().controlSize(.mini)
                    .tint(neutral ? accentBlue : .white) }
                Text(busy ? "处理中…" : title)
                    .font(.system(size: 12.5, weight: .semibold))
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
            }
            .foregroundColor(neutral
                             ? ink.opacity(enabled && !busy ? 1 : 0.35)
                             : .white)
            .padding(.horizontal, fixedWidth == nil && !fillWidth ? 14 : 6)
            .frame(width: fixedWidth, height: deviceButtonHeight)
            // 按钮始终撑开：没给定宽/最小宽也至少一格宽（74），
            // 不被同行长文字挤塌（老板截图 V2506A「连接」钮塌陷）。
            .frame(minWidth: minWidth ?? fixedWidth
                       ?? (fillWidth ? nil : deviceButtonWidth),
                   maxWidth: fillWidth ? .infinity : nil)
            .background(neutral
                        ? Color.black.opacity(enabled && !busy ? 0.06 : 0.03)
                        : color.opacity(enabled && !busy ? 1 : 0.35),
                        in: Capsule())
            .contentShape(Capsule())
            // 定宽/最小宽是硬尺寸：同行文字再长也不许把按钮压窄，
            // 宁可让文字截断。fillWidth 的等分钮除外（要铺满格）。
            .fixedSize(horizontal: !fillWidth, vertical: true)
        }
        .buttonStyle(PressableStyle())
        .disabled(!enabled || busy)
        .layoutPriority(2)
    }
}

struct ActionRow: View {
    var icon: String
    var iconColor: Color
    var title: String
    var subtitle: String
    var buttonTitle: String
    var buttonColor: Color = accentGreen
    var neutralButton: Bool = false
    var enabled: Bool = true
    var action: () -> Void
    var body: some View {
        HStack(spacing: 12) {
            AppIcon(name: icon, size: 17, color: iconColor)
                .frame(width: 36, height: 36)
                .background(iconColor.opacity(0.13), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.system(size: 15, weight: .medium))
                    .foregroundColor(ink).lineLimit(1)
                Text(subtitle).font(.system(size: 12)).foregroundColor(subInk)
                    .lineLimit(1).truncationMode(.tail)
            }
            .layoutPriority(1)
            Spacer(minLength: 8)
            PillButton(title: buttonTitle, fixedWidth: deviceButtonWidth,
                       color: buttonColor, neutral: neutralButton,
                       enabled: enabled, action: action)
        }
    }
}

/// 折叠卡（简约化分层：B 低频 / C 救急默认收起一行，点开展开）。
/// 收起时只占一行入口；内容只在展开后才建（应用/文件列表点开才加载）。
struct FoldCard<Content: View>: View {
    var title: String
    var subtitle: String? = nil
    var icon: String? = nil
    var iconColor: Color = subInk
    @Binding var expanded: Bool
    @ViewBuilder var content: Content
    var body: some View {
        Card {
            VStack(alignment: .leading, spacing: expanded ? 10 : 0) {
                Button(action: {
                    withAnimation(.easeInOut(duration: 0.18)) {
                        expanded.toggle()
                    }
                }) {
                    HStack(spacing: 8) {
                        if let icon = icon {
                            AppIcon(name: icon, size: 16, color: iconColor)
                        }
                        VStack(alignment: .leading, spacing: 1) {
                            Text(title)
                                .font(.system(size: 14.5, weight: .semibold))
                                .foregroundColor(ink).lineLimit(1)
                            if let subtitle = subtitle {
                                Text(subtitle)
                                    .font(.system(size: 11.5))
                                    .foregroundColor(subInk)
                                    .lineLimit(1).truncationMode(.tail)
                            }
                        }
                        .layoutPriority(1)
                        Spacer(minLength: 8)
                        AppIcon(name: expanded ? "chevron-up" : "chevron-down",
                                size: 13, color: subInk)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(PressableStyle())
                .help(expanded ? "收起\(title)" : "展开\(title)")
                if expanded { content }
            }
        }
    }
}

struct CapsuleTabs: View {
    var names: [String]
    @Binding var selection: Int
    var body: some View {
        HStack(spacing: 2) {
            ForEach(Array(names.enumerated()), id: \.offset) { i, name in
                Button(action: { selection = i }) {
                    Text(name)
                        .font(.system(size: 13, weight: selection == i ? .semibold : .regular))
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                        .foregroundColor(selection == i ? ink : subInk)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 6)
                        .background(selection == i ? Color.white : Color.clear, in: Capsule())
                        .contentShape(Capsule())
                        .shadow(color: selection == i ? Color.black.opacity(0.10) : .clear, radius: 3, y: 1)
                }
                .buttonStyle(PressableStyle())
            }
        }
        .padding(3)
        .background(Color.black.opacity(0.06), in: Capsule())
    }
}

struct Field: View {
    var placeholder: String
    @Binding var text: String
    var body: some View {
        TextField(placeholder, text: $text)
            .textFieldStyle(.plain)
            .frame(minWidth: 0, maxWidth: .infinity)
            .font(.system(size: 13))
            .foregroundColor(ink)
            .padding(.horizontal, 12).padding(.vertical, 8)
            .background(Color.white.opacity(0.75), in: Capsule())
            .overlay(Capsule().stroke(Color.black.opacity(0.08), lineWidth: 1))
    }
}

struct ContentView: View {
    @StateObject var m = Model()
    @State var tab: Int

    init(previewMode: Bool = false) {
        self.previewMode = previewMode
        // 离线预览可指定页签：PHONELINK_PREVIEW_TAB=0 连接 1 投屏 2 发送
        // 3 同步 4 设置（逐页截图核对按钮/文案挤压用）
        // 正式打开：首次落连接页自动扫描+引导，已连落投屏/发送页。
        let defaults = UserDefaults.standard
        let pairedData = defaults.data(forKey: "pairedPhones")
        let initial = initialTaskTab(
            hasOnboarded: defaults.bool(forKey: "hasOnboarded"),
            mirrorConnected: false,
            syncPaired: (pairedData?.count ?? 0) > 2)
        _tab = State(initialValue: previewMode
                     ? Int(ProcessInfo.processInfo
                           .environment["PHONELINK_PREVIEW_TAB"] ?? "") ?? 0
                     : initial.rawValue)
    }
    @State var connMode: ConnMode = .nativeQR
    /// 跳「App 扫码」时递增，连接页据此滚动定位到二维码面板。
    @State var appQRScrollToken = 0
    @State var codeSegment = 0   // 输入投屏码面板：0 投屏码 1 同步码
    // 简约化折叠态：低频/救急默认收起，点开才展开（内容点开才加载）
    @State var showOtherConn = false      // 连接：其他连接方式
    @State var showDiagnostics = false    // 连接：连接诊断（页尾）
    @State var showMirrorQuality = false  // 投屏：画质与屏幕
    @State var showApps = false           // 投屏：应用列表
    @State var showFiles = false          // 发送：文件与相册
    @State var showSyncNotifDetail = false // 同步：通知范围/白名单
    @State var showSyncClipDetail = false  // 同步：剪贴板方向
    /// 首屏扫码面板已激活的方式（防通道状态抖动反复换码打断扫码）
    @State var activatedQRMode: ConnMode? = nil
    var previewMode = false

    /// 双通道都通：连接页只剩设备列表+状态，不摆扫码宫格。
    var bothChannelsOn: Bool {
        m.channelState.mirrorOn && m.channelState.syncOn
    }

    var body: some View {
        ZStack {
            if !previewMode { VisualEffectView().ignoresSafeArea() }
            LinearGradient(colors: [Color(red: 0.93, green: 0.96, blue: 0.99).opacity(previewMode ? 1 : 0.55),
                                    Color(red: 0.86, green: 0.92, blue: 0.98).opacity(previewMode ? 1 : 0.45),
                                    Color(red: 0.90, green: 0.95, blue: 0.94).opacity(previewMode ? 1 : 0.50)],
                           startPoint: .topLeading, endPoint: .bottomTrailing)
                .ignoresSafeArea()

            VStack(alignment: .leading, spacing: 12) {
                // 头部：未连接时大标题+当前设备两行；已连接压缩成一行，
                // 把首屏高度还给主任务（当前设备仍常驻，防多台误操作）。
                if m.connected {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text("TwinLink")
                            .font(.system(size: 22, weight: .bold))
                            .foregroundColor(ink).lineLimit(1)
                        Text("双生")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundColor(subInk).lineLimit(1)
                        Spacer(minLength: 8)
                        Text(m.currentDeviceName)
                            .font(.system(size: 13, weight: .medium))
                            .foregroundColor(subInk)
                            .lineLimit(1).truncationMode(.tail)
                    }
                    .padding(.top, 6)
                } else {
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Text("TwinLink")
                                .font(.system(size: 32, weight: .bold))
                                .foregroundColor(ink)
                                .lineLimit(1)
                            Text("双生")
                                .font(.system(size: 15, weight: .semibold))
                                .foregroundColor(subInk)
                                .lineLimit(1)
                        }
                        Text("当前设备：\(m.currentDeviceName)")
                            .font(.system(size: 13, weight: .medium))
                            .foregroundColor(subInk)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                    .padding(.top, 6)
                }

                // 五类任务导航：连接 / 投屏 / 发送 / 同步 / 设置
                CapsuleTabs(names: TaskTab.allCases.map { $0.title },
                            selection: $tab)

                // 双通道状态条常驻：投屏● 同步●，缺哪个点哪个补
                statusBar

                if !m.progressLabel.isEmpty {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text(m.progressLabel)
                            .font(.system(size: 12.5, weight: .medium))
                            .foregroundColor(accentBlue)
                            .lineLimit(1).truncationMode(.middle)
                    }
                    .padding(.horizontal, 12).padding(.vertical, 7)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(accentBlue.opacity(0.10), in: Capsule())
                }

                tabContent

                Spacer(minLength: 0)
            }
            .frame(width: 424, alignment: .leading)
            .padding(.horizontal, 18)
            .padding(.bottom, 10)
        }
        .overlay(alignment: .bottom) {
            if !previewMode { ToastOverlay(m: m) }
        }
        .alert("还没装手机 App", isPresented: Binding(
            get: { m.companionPrompt != nil },
            set: { if !$0 { m.companionPrompt = nil } }),
               presenting: m.companionPrompt) { prompt in
            Button("一键推送安装") { m.confirmCompanionInstall(prompt) }
            Button("稍后", role: .cancel) {
                m.dismissCompanionPrompt(prompt)
            }
        } message: { prompt in
            Text("\(prompt.model) 已连上投屏，但还没装 TwinLink 手机 App。装上才有通知同步、剪贴板和文件快传。现在推送随包 APK 安装？装好后需手机 App 扫码连接同步，会带你去「App 扫码」二维码处。")
        }
        .onChange(of: m.pendingGuideSync) { _, guide in
            guard guide, !previewMode else { return }
            m.pendingGuideSync = false
            goConnect(.appQR)
        }
        .sheet(isPresented: Binding(
            get: { m.showOnboarding && !previewMode },
            set: { if !$0 { m.finishOnboarding() } })) {
            OnboardingView(m: m) {
                // 引导走完落连接页，扫描已经在自动跑
                tab = TaskTab.connection.rawValue
                m.startDiscovery()
                m.refresh()
            }
        }
        .frame(width: 460, height: previewMode ? 1800 : 720)
        .onAppear {
            if previewMode { return }
            m.startPolling()  // 文件列表默认不加载，发送页展开「文件与相册」才拉
            updateWindowTitle()
            DispatchQueue.main.async {
                for w in NSApp.windows where !(w is NSPanel) {
                    w.isOpaque = false; w.backgroundColor = .clear
                    w.titlebarAppearsTransparent = true
                    w.appearance = NSAppearance(named: .aqua)
                }
                updateWindowTitle()
            }
        }
        .onChange(of: m.currentDeviceName) { _, _ in
            if !previewMode { updateWindowTitle() }
        }
        .onChange(of: connMode) { _, mode in
            if previewMode { return }
            // 扫码面板可见才跑配对/换新码：已双通折叠收起时不空跑
            if mode == .nativeQR && tab == TaskTab.connection.rawValue
                && (!m.channelState.mirrorOn || showOtherConn) {
                m.startQRPairing()
            } else if mode != .nativeQR {
                m.stopBrowsers()
            }
            // 进「App 扫码」区一律换新同步码（旧码剩几秒也换，防过期）
            if mode == .appQR && (!m.channelState.syncOn || showOtherConn) {
                m.refreshCompanionPairingOnEntry()
            }
        }
        .onChange(of: tab) { _, newTab in
            if previewMode { return }
            if newTab == TaskTab.connection.rawValue {
                m.startDiscovery()
                m.refresh()
                if connMode == .nativeQR
                    && (!m.channelState.mirrorOn || showOtherConn) {
                    m.startQRPairing()
                }
                // 回连接页时正停在「App 扫码」区：同步码换新的再扫
                if connMode == .appQR
                    && (!m.channelState.syncOn || showOtherConn) {
                    m.refreshCompanionPairingOnEntry()
                }
                // 首屏自动展开的缺通道面板也要激活（connMode 可能
                // 还停在上一种方式）
                if connMode != missingQRMode {
                    activateMissingQRPanel(force: true)
                }
            } else if connMode == .nativeQR {
                m.stopBrowsers()
            }
        }
        // 通道状态变化时首屏扫码面板自动切换（缺哪条展开哪种码），
        // 新面板的配对/新码要跟着启动，不能只换界面不换逻辑
        .onChange(of: m.channelState.mirrorOn) { _, _ in
            if !previewMode && tab == TaskTab.connection.rawValue {
                activateMissingQRPanel()
            }
        }
        .onChange(of: m.channelState.syncOn) { _, _ in
            if !previewMode && tab == TaskTab.connection.rawValue {
                activateMissingQRPanel()
            }
        }
    }

    /// 首屏缺通道扫码面板的逻辑激活：原生扫码启动配对监听，
    /// App 扫码换一张新同步码（入口刷新自带 2 秒去重）。
    func activateMissingQRPanel(force: Bool = false) {
        if bothChannelsOn { activatedQRMode = nil; return }
        // 同一种码已激活就不重复换码（通道探活抖动不打断正在扫的码）
        if !force && activatedQRMode == missingQRMode { return }
        activatedQRMode = missingQRMode
        if missingQRMode == .nativeQR {
            m.startQRPairing()
        } else {
            m.refreshCompanionPairingOnEntry()
        }
    }

    /// 标题栏显示当前设备名（多台时一眼确认操作的是哪台）。
    func updateWindowTitle() {
        let appName = Bundle.main.object(
            forInfoDictionaryKey: "CFBundleDisplayName") as? String
            ?? Bundle.main.object(
                forInfoDictionaryKey: "CFBundleName") as? String
            ?? "TwinLink"
        for w in NSApp.windows where !(w is NSPanel) {
            w.title = "\(appName) · \(m.currentDeviceName)"
        }
    }

    /// 当前页（@ViewBuilder switch 直接返回各 tab；builder 里的 switch 是
    /// buildEither 分支，分支内不能写赋值语句，否则 () 无法 conform View）。
    @ViewBuilder
    func tabView(_ t: TaskTab) -> some View {
        switch t {
        case .connection: connectionTab
        case .mirror: mirrorTab
        case .send: sendTab
        case .sync: syncTab
        case .settings: SettingsTab(m: m, tab: $tab)
        }
    }

    @ViewBuilder
    var currentTab: some View {
        tabView(TaskTab(rawValue: tab) ?? .connection)
    }

    @ViewBuilder
    var tabContent: some View {
        if previewMode {
            currentTab.frame(width: 424)
        } else {
            // 每页独立滚动容器，切换 tab 重建容器从顶部开始（不保留进度）；
            // 点补同步提示跳进来时滚动定位到「App 扫码」二维码面板
            ScrollViewReader { proxy in
                ScrollView(showsIndicators: false) {
                    currentTab.padding(.bottom, 20)
                        .frame(width: 424, alignment: .leading)
                }
                // 滚动条隐藏，底部渐隐暗示下面还有内容
                .overlay(alignment: .bottom) {
                    LinearGradient(
                        colors: [Color.clear,
                                 Color(red: 0.90, green: 0.95, blue: 0.94)
                                     .opacity(0.9)],
                        startPoint: .top, endPoint: .bottom)
                        .frame(height: 26)
                        .allowsHitTesting(false)
                }
                .id(tab)
                .onChange(of: appQRScrollToken) { _, _ in
                    // 等 tab/面板切换布局完成再滚，避免滚到旧位置
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) {
                        withAnimation(.easeInOut(duration: 0.3)) {
                            proxy.scrollTo("appQRPanel", anchor: .top)
                        }
                    }
                }
            }
        }
    }

    /// 跳到连接页并选好方式（状态点补通道、设备行补投屏/补同步共用）。
    /// 补同步（.appQR）：展开「App 扫码」面板、同步码一律自动刷新成
    /// 新码（不看旧码剩余，防扫到过期码），并滚动定位到二维码处，
    /// 不用用户自己往下找。
    func goConnect(_ mode: ConnMode) {
        tab = TaskTab.connection.rawValue
        connMode = mode
        // 目标方式在「其他连接方式」折叠里（输码/USB/热点，或已双通时
        // 的扫码）就展开折叠，别让用户自己找
        if mode == .code || mode == .usb || mode == .hotspot
            || bothChannelsOn {
            showOtherConn = true
        }
        if mode == .appQR { appQRScrollToken += 1 }
        if previewMode { return }
        m.startDiscovery()
        if mode == .nativeQR { m.startQRPairing() }
        if mode == .appQR {
            m.refreshCompanionPairingOnEntry()
        }
    }

    // MARK: 常驻双通道状态条

    var statusBar: some View {
        let state = m.channelState
        return VStack(alignment: .leading, spacing: 6) {
          HStack(spacing: 8) {
            channelButton(label: "投屏", on: state.mirrorOn,
                          detail: state.mirrorDetail,
                          fixTitle: state.mirrorFixTitle) {
                if state.mirrorOn {
                    tab = TaskTab.mirror.rawValue
                } else {
                    goConnect(.nativeQR)
                }
            }
            channelButton(label: "同步", on: state.syncOn,
                          detail: state.syncDetail,
                          fixTitle: state.syncFixTitle) {
                if state.syncOn {
                    tab = TaskTab.sync.rawValue
                } else if state.syncFixTitle == "重新连接" {
                    if let phone = m.currentPaired {
                        m.reconnectPaired(phone)
                    } else {
                        goConnect(.appQR)
                    }
                } else {
                    goConnect(.appQR)
                }
            }
            // 状态条只报状态+补法：断开收进设备行「⋯」菜单（带确认），
            // 重新连接在设置·高级；红色按钮不常驻。
          }
          // 配对失效：mDNS 看得到手机但多次连不上，明说重新扫码一次，
          // 点整行一键直达「手机原生扫码」二维码，不只报连接失败。
          if m.pairingExpiredHint && !m.connected {
              Button(action: { goConnect(.nativeQR) }) {
                  HStack(spacing: 5) {
                      AppIcon(name: "scan", size: 12,
                              color: Color(red: 0.85, green: 0.45, blue: 0.05))
                      Text(pairingExpiredHintText)
                          .font(.system(size: 12, weight: .semibold))
                          .fixedSize(horizontal: false, vertical: true)
                      Spacer(minLength: 4)
                      AppIcon(name: "chevron-right", size: 10,
                              color: Color(red: 0.85, green: 0.45, blue: 0.05))
                  }
                  .foregroundColor(Color(red: 0.85, green: 0.45, blue: 0.05))
                  .frame(maxWidth: .infinity, alignment: .leading)
                  .contentShape(Rectangle())
              }
              .buttonStyle(PressableStyle())
              .help("点这里直达手机原生扫码二维码，重新配对一次之后免扫")
          } else if !m.connected && !m.reconnectStatus.isEmpty {
              Text(m.reconnectStatus)
                  .font(.system(size: 11.5)).foregroundColor(subInk)
                  .fixedSize(horizontal: false, vertical: true)
                  .frame(maxWidth: .infinity, alignment: .leading)
          }
          // 补同步提示写清需手机 App 扫码连接，点整行跳二维码处
          // 已发现手机且同步配对丢失时，设备卡已给出「点连接+手机确认」
          // 正确路径，状态条不再摆相冲突的「去扫码」提示
          if let hint = state.syncFixHint,
             !(m.pairedPhones.isEmpty && !m.discovered.isEmpty) {
              Button(action: { goConnect(.appQR) }) {
                  HStack(spacing: 5) {
                      AppIcon(name: "scan", size: 12, color: accentBlue)
                      Text(hint)
                          .font(.system(size: 12, weight: .medium))
                          .lineLimit(1).truncationMode(.tail)
                      AppIcon(name: "chevron-right", size: 10,
                              color: accentBlue)
                  }
                  .foregroundColor(accentBlue)
                  .frame(maxWidth: .infinity, alignment: .leading)
                  .contentShape(Rectangle())
              }
              .buttonStyle(PressableStyle())
              .help("需手机 App 扫码连接：点这里跳到连接页「App 扫码」二维码")
          }
        }
        .padding(.horizontal, 12).padding(.vertical, 8)
        .background(Color.white.opacity(0.55),
                    in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous)
            .stroke(Color.white.opacity(0.75), lineWidth: 1))
    }

    func channelButton(label: String, on: Bool, detail: String,
                       fixTitle: String?,
                       action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 5) {
                Circle().fill(on ? accentGreen : Color.black.opacity(0.18))
                    .frame(width: 8, height: 8)
                Text("\(label) \(detail)")
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundColor(on ? ink : subInk)
                    .lineLimit(1)
                    .truncationMode(.tail)
                if let fixTitle = fixTitle {
                    Text(fixTitle)
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundColor(accentBlue)
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                    AppIcon(name: "chevron-right", size: 10,
                            color: accentBlue)
                }
            }
            .padding(.horizontal, 8)
            .frame(maxWidth: .infinity, minHeight: deviceButtonHeight)
            .background(fixTitle == nil ? Color.black.opacity(0.04)
                        : accentBlue.opacity(0.10), in: Capsule())
        }
        .buttonStyle(PressableStyle())
        .help(on ? "\(label)已连接，点看\(label)页"
                 : "\(label)未连接，点\(fixTitle ?? "补齐")")
    }

    // MARK: 连接页（简约化：设备列表主卡 + 缺哪条只展开哪种码，
    // 其他方式/装 App/诊断折叠页尾；已双通只剩设备列表+状态）

    /// 缺通道时首屏展开的扫码面板：只展开缺的那种码。
    /// 都缺时默认先补投屏（原生扫码），用户点了补同步则切 App 扫码。
    var missingQRMode: ConnMode {
        let state = m.channelState
        if state.mirrorOn && !state.syncOn { return .appQR }
        if !state.mirrorOn && state.syncOn { return .nativeQR }
        return connMode == .appQR ? .appQR : .nativeQR
    }

    var connectionTab: some View {
        VStack(spacing: 12) {
            // S 核心：扫描设备列表主卡（点连接/设当前/补缺通道都在行内）
            DeviceListCard(m: m) { mode in goConnect(mode) }

            // 缺通道只展开缺的那种码；已双通不摆扫码宫格
            if !bothChannelsOn {
                Card {
                    connPanel(missingQRMode)
                }
            }

            // B 低频：其他连接方式折叠（输码/USB/热点；已双通时
            // 扫码也收进来，换台配对时点开用）
            FoldCard(title: "其他连接方式",
                     subtitle: bothChannelsOn
                         ? "扫码、输码、USB、热点，换台或救急时用"
                         : "扫不了码时：输码、USB、热点直连",
                     icon: "connect",
                     expanded: $showOtherConn) {
                VStack(alignment: .leading, spacing: 10) {
                    LazyVGrid(columns: [GridItem(.flexible(), spacing: 10),
                                        GridItem(.flexible(), spacing: 10)],
                              spacing: 10) {
                        ForEach(bothChannelsOn
                                ? ConnMode.allCases
                                : [.code, .usb, .hotspot],
                                id: \.self) { mode in
                            connModeCell(mode)
                        }
                    }
                    // 选中方式的面板只在折叠内出现一次（首屏扫码面板
                    // 展开时这里不重复摆同一面板）
                    if bothChannelsOn || connMode == .code
                        || connMode == .usb || connMode == .hotspot {
                        connPanel(connMode)
                    }
                }
            }

            // B 低频：装手机 App 一行折叠；已装/同步已通就消失
            if !m.channelState.syncOn && m.companionInstalled != true {
                CompanionDownloadCard(m: m)
            }

            // C 救急：连接诊断页尾一行入口，点了才跑；TUN 只留这一处
            FoldCard(title: "连接诊断",
                     subtitle: "连不上时查一遍卡在哪一步",
                     icon: "stethoscope",
                     expanded: $showDiagnostics) {
                VStack(alignment: .leading, spacing: 10) {
                    HStack(spacing: 8) {
                        PillButton(title: m.diagRunning ? "诊断中" : "开始诊断",
                                   fixedWidth: deviceButtonWidth,
                                   neutral: true,
                                   enabled: !m.diagRunning) {
                            m.runDiagnostics()
                        }
                        Spacer()
                    }
                    ForEach(m.diagItems) { item in
                        HStack(alignment: .top, spacing: 7) {
                            AppIcon(name: item.ok ? "check" : "x", size: 14,
                                    color: item.ok ? accentGreen
                                                   : Color.red.opacity(0.85))
                            Text(item.text)
                                .font(.system(size: 12.5)).foregroundColor(ink)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    TunGuideView(m: m)
                }
            }
        }
    }

    /// 连接方式格（折叠内）：标题+通道胶囊+场景，选中蓝底。
    func connModeCell(_ mode: ConnMode) -> some View {
        Button(action: {
            connMode = mode
            // 已停在「App 扫码」再点一次也换新码
            // （connMode 没变、onChange 不会触发）
            if mode == .appQR && !previewMode {
                m.refreshCompanionPairingOnEntry()
            }
            if mode == .nativeQR && !previewMode {
                m.startQRPairing()
            }
        }) {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    AppIcon(name: mode.icon, size: 16,
                            color: connMode == mode ? .white : ink)
                    Text(mode.rawValue)
                        .font(.system(size: 13.5, weight: .semibold))
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                }
                Text(mode.channel)
                    .font(.system(size: 10.5, weight: .semibold))
                    .lineLimit(1)
                    .padding(.horizontal, 6).padding(.vertical, 1)
                    .background((connMode == mode
                                 ? Color.white.opacity(0.25)
                                 : accentBlue.opacity(0.12)),
                                in: Capsule())
                Text(mode.scene)
                    .font(.system(size: 11))
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .foregroundColor(connMode == mode ? .white : ink)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(11)
            .background(connMode == mode ? accentBlue
                        : Color.black.opacity(0.05),
                        in: RoundedRectangle(cornerRadius: 12,
                                             style: .continuous))
        }
        .buttonStyle(PressableStyle())
    }

    @ViewBuilder
    func connPanel(_ mode: ConnMode) -> some View {
        switch mode {
        case .nativeQR:
            VStack(spacing: 10) {
                panelTitle("手机原生扫码 · 只管投屏",
                           subtitle: "手机系统扫电脑的码，连上就能投屏操控")
                if m.pairingExpiredHint && !m.connected {
                    Text(pairingExpiredHintText
                         + "。无线调试的旧配对凭据失效了（安卓安全机制），扫下面这个码重新配对一次就行。")
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundColor(Color(red: 0.85, green: 0.45, blue: 0.05))
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(10)
                        .background(Color.orange.opacity(0.12),
                                    in: RoundedRectangle(cornerRadius: 10,
                                                         style: .continuous))
                }
                if let img = m.qrImage {
                    Image(nsImage: img)
                        .resizable()
                        .interpolation(.none)
                        .frame(width: 168, height: 168)
                        .padding(10)
                        .background(Color.white, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                }
                Text("1. 手机打开「开发者选项 > 无线调试」。\n2. 点「使用二维码配对设备」。\n3. 扫上面的码，配对后自动连接。通知同步是另一条通道，用「App 扫码」补。")
                    .font(.system(size: 12.5)).foregroundColor(subInk)
                    .lineSpacing(3)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .fixedSize(horizontal: false, vertical: true)
                HStack(alignment: .top) {
                    Text(m.qrStatus)
                        .font(.system(size: 12)).foregroundColor(accentBlue)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer()
                    PillButton(title: "刷新二维码", fixedWidth: deviceButtonWidth, neutral: true) {
                        m.startQRPairing()
                    }
                }
            }
            .frame(maxWidth: .infinity)
        case .appQR:
            CompanionPairCard(m: m)
                .id("appQRPanel")
        case .code:
            VStack(alignment: .leading, spacing: 9) {
                panelTitle("输入投屏码 · 扫不了码时手输",
                           subtitle: "投屏码管投屏，同步码管通知剪贴板，别填混")
                CapsuleTabs(names: ["投屏码", "同步码"], selection: $codeSegment)
                if codeSegment == 0 {
                    Text("手机「无线调试 > 使用配对码配对设备」里显示的地址和 6 位配对码，填到下面。")
                        .font(.system(size: 12.5)).foregroundColor(subInk)
                        .fixedSize(horizontal: false, vertical: true)
                    Field(placeholder: "配对地址，如 192.168.1.100:37123", text: $m.pairAddress)
                    Field(placeholder: "6 位配对码", text: $m.pairCodeInput)
                    Field(placeholder: "连接地址（可不填）", text: $m.connectAddress)
                    HStack(alignment: .top) {
                        Text(m.pairStatus)
                            .font(.system(size: 12)).foregroundColor(accentBlue)
                            .fixedSize(horizontal: false, vertical: true)
                        Spacer()
                        PillButton(title: "配对并连接", fixedWidth: deviceButtonWidth, color: accentBlue,
                                   busy: m.busyTasks["pair"] != nil) { m.manualPair() }
                    }
                } else {
                    Text("手机 TwinLink 连接页展开「输入同步码」，把手机地址和 6 位同步码填到下面，通知剪贴板就通了。扫码更省事时用「App 扫码」。")
                        .font(.system(size: 12.5)).foregroundColor(subInk)
                        .fixedSize(horizontal: false, vertical: true)
                    Field(placeholder: "手机地址，如 192.168.1.100", text: $m.syncCodePhoneIP)
                    Field(placeholder: "6 位同步码", text: $m.syncCodeInput)
                    HStack(alignment: .top) {
                        Text(m.syncCodeStatus)
                            .font(.system(size: 12)).foregroundColor(accentBlue)
                            .fixedSize(horizontal: false, vertical: true)
                        Spacer()
                        PillButton(title: "配对并连接", fixedWidth: deviceButtonWidth, color: accentBlue,
                                   busy: m.connectingHost != nil) { m.pairWithPhoneCode() }
                    }
                }
            }
        case .usb:
            VStack(alignment: .leading, spacing: 8) {
                panelTitle("USB 插线 · 只管投屏",
                           subtitle: "最稳的连接，没 Wi-Fi 也能投屏传文件")
                Text(m.unauthorized ? "手机已插上，就差授权这一步。"
                     : (m.connected && m.connType == "USB"
                        ? "已通过 USB 连上，可以投屏了。"
                        : "插上数据线就会自动识别。"))
                    .font(.system(size: 13, weight: .medium)).foregroundColor(ink)
                Text("1. 用数据线把手机连到 Mac。\n2. 手机打开「开发者选项 > USB 调试」。\n3. 手机弹窗点「允许」（勾上始终允许以后免点），这里自动变成已连接。同步通道没配对时，再用「App 扫码」补。")
                    .font(.system(size: 12.5)).foregroundColor(subInk)
                    .lineSpacing(3)
                    .fixedSize(horizontal: false, vertical: true)
                if m.connected && m.connType == "USB" {
                    HStack(alignment: .top) {
                        Text("想拔线也能投屏？先转无线，之后同 Wi-Fi 自动连。")
                            .font(.system(size: 12)).foregroundColor(subInk)
                            .fixedSize(horizontal: false, vertical: true)
                        Spacer()
                        PillButton(title: "转无线", fixedWidth: deviceButtonWidth, color: accentBlue,
                                   busy: m.busyTasks["usbWifi"] != nil) {
                            m.usbToWireless()
                        }
                    }
                }
            }
        case .hotspot:
            HotspotPanel(m: m)
        }
    }

    func panelTitle(_ title: String, subtitle: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title).font(.system(size: 14, weight: .semibold))
                .foregroundColor(ink).lineLimit(1)
            Text(subtitle).font(.system(size: 12)).foregroundColor(subInk)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    // MARK: 投屏页（简约化：主钮与设备名电量同卡首屏上半；
    // 截图+找手机次级双钮，录屏次级行，画质/应用折叠点开才加载）

    var mirrorTab: some View {
        VStack(spacing: 12) {
            // S 核心卡：设备名+电量+开始/停止投屏一个彩色主钮
            Card(tint: m.connected || !m.pairedPhones.isEmpty
                 ? Color(red: 0.86, green: 0.95, blue: 0.89).opacity(0.78)
                 : Color.white.opacity(0.62)) {
                VStack(alignment: .leading, spacing: 10) {
                    HStack(spacing: 8) {
                        AppIcon(name: "phone", size: 16,
                                color: m.connected ? accentGreen : subInk)
                        Text(m.currentDeviceName)
                            .font(.system(size: 15.5, weight: .semibold))
                            .foregroundColor(ink)
                            .lineLimit(1).truncationMode(.tail)
                        if let b = m.battery {
                            Text("电量 \(b)%")
                                .font(.system(size: 12)).foregroundColor(subInk)
                                .lineLimit(1)
                                .fixedSize(horizontal: true, vertical: false)
                        }
                        Spacer(minLength: 8)
                        if m.busy || !m.busyTasks.isEmpty {
                            ProgressView().controlSize(.small)
                        }
                        if m.deviceRows.count > 1 {
                            Button(action: {
                                tab = TaskTab.connection.rawValue
                            }) {
                                Text("切换设备").font(.system(size: 12))
                                    .foregroundColor(accentBlue)
                                    .lineLimit(1)
                                    .fixedSize(horizontal: true,
                                               vertical: false)
                            }.buttonStyle(PressableStyle())
                        }
                    }
                    Button(action: {
                        if !m.connected { goConnect(.nativeQR) }
                        else if m.mirroring { m.stopMirror() }
                        else { m.startMirror() }
                    }) {
                        HStack(spacing: 8) {
                            AppIcon(name: !m.connected ? "connect"
                                          : (m.mirroring ? "stop" : "mirror"),
                                    size: 16, color: .white)
                            Text(!m.connected ? "先连手机再投屏"
                                 : (m.mirroring ? "停止投屏" : "开始投屏"))
                                .font(.system(size: 15, weight: .semibold))
                                .lineLimit(1)
                        }
                        .foregroundColor(.white)
                        .frame(maxWidth: .infinity).padding(.vertical, 13)
                        // 停止投屏用深色中性钮，红色不常驻
                        .background(!m.connected ? accentBlue
                                    : (m.mirroring ? ink : accentGreen),
                                    in: RoundedRectangle(cornerRadius: 16,
                                                         style: .continuous))
                    }
                    .buttonStyle(PressableStyle())
                    if m.mirroringSerials.count > 1 {
                        Text("正在投屏 \(m.mirroringSerials.count) 台（上限 \(MAX_MIRROR_COUNT) 台）。")
                            .font(.system(size: 11.5)).foregroundColor(subInk)
                            .lineLimit(1)
                    } else if m.unauthorized {
                        Text("手机已插上但还没授权：拿起手机，点弹窗里的「允许 USB 调试」就会连上。")
                            .font(.system(size: 12.5)).foregroundColor(subInk)
                            .fixedSize(horizontal: false, vertical: true)
                    } else if !m.connected {
                        Text("投屏未连接。点上面状态条的「补投屏」，或去「连接」页扫码。")
                            .font(.system(size: 12.5)).foregroundColor(subInk)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }

            // A 重要次级双钮：截图 + 找手机（中性卡，无彩虹色）
            HStack(spacing: 10) {
                commonButton(icon: "camera", title: "截图",
                             subtitle: m.busyTasks["screenshot"] != nil
                                 ? "正在截图…" : "存到 Mac 桌面",
                             enabled: m.connected
                                 && m.busyTasks["screenshot"] == nil) {
                    m.screenshot()
                }
                commonButton(icon: "bell",
                             title: m.ringing ? "停止响铃" : "找手机",
                             subtitle: m.ringing ? "正在响铃震动"
                                 : "响铃震动找手机",
                             enabled: m.connected) { m.toggleRing() }
            }

            // A 重要次级行：录屏（中性钮+红点）
            RecordRow(m: m)

            // B 低频折叠：画质与屏幕（原齿轮弹窗已删，只留这一处）
            FoldCard(title: "画质与屏幕",
                     subtitle: "画质、熄屏投屏、保持常亮、自建窗口",
                     icon: "settings",
                     expanded: $showMirrorQuality) {
                VStack(alignment: .leading, spacing: 10) {
                    MirrorSettingsCard(m: m)
                    Text("投屏窗口内可操作导航键、音量、截图与录屏；快捷键 ⌘1 返回 · ⌘2 主页 · ⌘3 多任务 · ⌘↑/⌘↓ 音量 · ⌘0 电源 · ⌘V 粘贴发送。")
                        .font(.system(size: 11.5)).foregroundColor(subInk)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            // B 低频折叠：应用列表点开才加载
            FoldCard(title: "应用",
                     subtitle: "点图标在当前设备（\(m.currentDeviceName)）上打开",
                     icon: "grid",
                     expanded: $showApps) {
                AppsTab(m: m)
            }
        }
    }

    func commonButton(icon: String, title: String, subtitle: String,
                      enabled: Bool,
                      action: @escaping () -> Void) -> some View {
        Button(action: action) {
            VStack(spacing: 5) {
                AppIcon(name: icon, size: 19,
                        color: enabled ? ink : subInk)
                Text(title).font(.system(size: 14, weight: .semibold))
                    .foregroundColor(enabled ? ink : subInk)
                    .lineLimit(1)
                Text(subtitle).font(.system(size: 10.5))
                    .foregroundColor(subInk).lineLimit(1)
            }
            .frame(maxWidth: .infinity).padding(.vertical, 12)
            .background(Color.white.opacity(0.62),
                        in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(Color.white.opacity(0.75), lineWidth: 1))
            .opacity(enabled ? 1 : 0.45)
        }
        .buttonStyle(PressableStyle())
        .disabled(!enabled)
    }

    // MARK: 发送页（简约化：一张发送卡+回执，文件与相册折叠默认收起不加载）

    var sendTab: some View {
        VStack(spacing: 12) {
            SendCard(m: m)
            FoldCard(title: "文件与相册",
                     subtitle: "当前设备（\(m.currentDeviceName)）的文件，取到 Mac 或导出相册",
                     icon: "folder",
                     expanded: $showFiles) {
                FilesTabV4(m: m)
            }
        }
    }

    // MARK: 同步页（简约化：一张清单卡，每项一个开关、细项展开；
    // 未配对只摆一张去扫码主卡，不摆灰开关）

    var syncTab: some View {
        VStack(spacing: 12) {
            if m.pairedPhones.isEmpty && !m.channelState.syncOn {
                Card {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack(spacing: 8) {
                            AppIcon(name: "sync", size: 16, color: accentBlue)
                            Text("同步未连接")
                                .font(.system(size: 14.5, weight: .semibold))
                                .foregroundColor(ink).lineLimit(1)
                        }
                        Text("需手机 App 扫码连接，通知和剪贴板才会同步到这台电脑。")
                            .font(.system(size: 12.5)).foregroundColor(subInk)
                            .fixedSize(horizontal: false, vertical: true)
                        PillButton(title: "去扫码", fillWidth: true,
                                   color: accentBlue) {
                            goConnect(.appQR)
                        }
                    }
                }
            } else {
                Card {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack(spacing: 8) {
                            AppIcon(name: "sync", size: 16, color: accentBlue)
                            Text("同步")
                                .font(.system(size: 14.5, weight: .semibold))
                                .foregroundColor(ink).lineLimit(1)
                            Spacer()
                            if m.channelState.syncOn {
                                Text("已连接")
                                    .font(.system(size: 11, weight: .semibold))
                                    .foregroundColor(accentGreen)
                                    .padding(.horizontal, 7)
                                    .padding(.vertical, 2)
                                    .background(accentGreen.opacity(0.14),
                                                in: Capsule())
                            } else {
                                PillButton(title: "重新连接",
                                           fixedWidth: deviceButtonWidth,
                                           color: accentBlue) {
                                    if let phone = m.currentPaired {
                                        m.reconnectPaired(phone)
                                    } else {
                                        goConnect(.appQR)
                                    }
                                }
                            }
                        }
                        // 通知同步：一个开关，范围/白名单展开细项
                        SmallToggle(title: "通知同步（手机通知弹到 Mac）",
                                    isOn: Binding(
                                        get: { m.settings.notificationSync },
                                        set: { v in m.updateSettings {
                                            $0.notificationSync = v } })) {}
                        if m.settings.notificationSync {
                            syncDetailToggle(title: "通知范围与白名单",
                                             expanded: $showSyncNotifDetail)
                            if showSyncNotifDetail {
                                SyncNotificationDetail(m: m)
                            }
                        }
                        Divider().opacity(0.5)
                        // 剪贴板同步：一个开关，方向展开细项
                        SmallToggle(title: "剪贴板同步（两边复制粘贴互通）",
                                    isOn: Binding(
                                        get: { m.settings.clipboardDesktopToPhone
                                            && m.settings.clipboardPhoneToDesktop },
                                        set: { v in m.updateSettings {
                                            $0.clipboardDesktopToPhone = v
                                            $0.clipboardPhoneToDesktop = v } })) {}
                        syncDetailToggle(title: "剪贴板方向",
                                         expanded: $showSyncClipDetail)
                        if showSyncClipDetail {
                            SyncClipboardDetail(m: m)
                        }
                        Text("作用于当前设备（\(m.currentDeviceName)）。\(m.receiverStatus)。")
                            .font(.system(size: 11.5)).foregroundColor(subInk)
                            .fixedSize(horizontal: false, vertical: true)
                        if !m.pendingSends.isEmpty {
                            Text("有 \(m.pendingSends.count) 条内容暂存，手机连上后自动发。")
                                .font(.system(size: 12, weight: .medium))
                                .foregroundColor(Color.orange)
                        }
                    }
                }
            }
        }
    }

    /// 同步清单细项展开行（次级文字+chevron）。
    func syncDetailToggle(title: String,
                          expanded: Binding<Bool>) -> some View {
        Button(action: {
            withAnimation(.easeInOut(duration: 0.18)) {
                expanded.wrappedValue.toggle()
            }
        }) {
            HStack(spacing: 5) {
                Text(title)
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundColor(subInk).lineLimit(1)
                AppIcon(name: expanded.wrappedValue
                        ? "chevron-up" : "chevron-down",
                        size: 11, color: subInk)
                Spacer()
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(PressableStyle())
    }

}


@main
struct PhoneLinkApp: App {
    init() {
        // 二维码自测：PHONELINK_QR_TEST=/path.png 生成配对二维码并用 Vision 解码校验后退出
        if let path = ProcessInfo.processInfo.environment["PHONELINK_QR_TEST"] {
            let payload = qrPayload(service: "adb-test12", code: "abcd2345")
            guard let img = makeQRImage(payload),
                  let tiff = img.tiffRepresentation,
                  let rep = NSBitmapImageRep(data: tiff),
                  let png = rep.representation(using: .png, properties: [:]),
                  let cg = rep.cgImage else {
                print("QR-TEST FAIL generate"); exit(1)
            }
            try? png.write(to: URL(fileURLWithPath: path))
            let req = VNDetectBarcodesRequest()
            req.symbologies = [.qr]
            let handler = VNImageRequestHandler(cgImage: cg, options: [:])
            do {
                try handler.perform([req])
                let decoded = req.results?.first?.payloadStringValue ?? ""
                print("QR-TEST payload=\(payload)")
                print("QR-TEST decoded=\(decoded)")
                print(decoded == payload ? "QR-TEST PASS" : "QR-TEST FAIL mismatch")
                exit(decoded == payload ? 0 : 1)
            } catch {
                print("QR-TEST FAIL vision \(error.localizedDescription)"); exit(1)
            }
        }
        // 自建投屏窗口离线预览：PHONELINK_PREVIEW_MIRROR_WINDOW=/path.png
        if let path = ProcessInfo.processInfo
            .environment["PHONELINK_PREVIEW_MIRROR_WINDOW"] {
            _ = NSApplication.shared
            let session = MirrorNativeSession(serial: "preview",
                                              modelName: "V2506A",
                                              quality: "均衡")
            session.previewOnly = true
            session.show()
            if let view = session.window?.contentView {
                view.layoutSubtreeIfNeeded()
                if let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) {
                    view.cacheDisplay(in: view.bounds, to: rep)
                    if let png = rep.representation(using: .png, properties: [:]) {
                        try? png.write(to: URL(fileURLWithPath: path))
                        print("MIRROR-WINDOW-PREVIEW OK")
                        exit(0)
                    }
                }
            }
            print("MIRROR-WINDOW-PREVIEW FAIL")
            exit(1)
        }
        // Agent 接入自测：PHONELINK_AGENT_TEST=1 打印接入文案并校验关键内容后退出
        if ProcessInfo.processInfo.environment["PHONELINK_AGENT_TEST"] != nil {
            let sentence = agentSkillSentence(skillPath: "/tmp/skills/twinlink/SKILL.md")
            let mcp = agentMcpConfig(agentDir: "/tmp/agent")
            let cli = agentCliExamples(agentDir: "/tmp/agent")
            let http = agentHttpExamples(token: "test-token")
            print(sentence)
            print(mcp)
            print(cli)
            let checks = ["请用 TwinLink 操作我的手机", "确认手机在线",
                          "github.com/baixueliang/twinlink-skill",
                          "/tmp/agent/mcp.mjs", "device-info", "--confirm",
                          "127.0.0.1:49323", "Bearer test-token", "409"]
            let all = [sentence, mcp, cli, http].joined(separator: "\n")
            let ok = checks.allSatisfy { all.contains($0) }
            print(ok ? "AGENT-TEST PASS" : "AGENT-TEST FAIL")
            exit(ok ? 0 : 1)
        }
        // Receiver 路由自测：PHONELINK_ROUTE_TEST=1 直调 routeReceiver 校验后退出
        // （不启监听、不弹通知、不写剪贴板：通知走过滤路径、剪贴板走 ignored 路径）
        if ProcessInfo.processInfo.environment["PHONELINK_ROUTE_TEST"] != nil {
            let ok = MainActor.assumeIsolated { () -> Bool in
                let mm = Model()
                mm.pairedPhones = [PairedPhone(token: "test-token",
                                               phoneHost: "192.168.1.10",
                                               phonePort: 49322, phoneName: "测试手机")]
                func head(_ method: String, _ path: String,
                          token: String? = "test-token") -> HTTPRequestHead {
                    var headers = ["content-length": "0"]
                    if let token = token { headers["authorization"] = "Bearer \(token)" }
                    return HTTPRequestHead(method: method, path: path,
                                           headers: headers, contentLength: 0,
                                           headerByteCount: 0)
                }
                var checks: [Bool] = []
                checks.append(mm.routeReceiver(head: head("GET", "/v1/ping", token: nil),
                                               body: Data(), sourceHost: "192.168.1.10").0 == 200)
                checks.append(mm.routeReceiver(head: head("GET", "/v1/settings", token: "wrong"),
                                               body: Data(), sourceHost: "192.168.1.10").0 == 401)
                checks.append(mm.routeReceiver(head: head("GET", "/v1/settings"),
                                               body: Data(), sourceHost: "8.8.8.8").0 == 403)
                let (setStatus, setBody) = mm.routeReceiver(
                    head: head("POST", "/v1/settings"),
                    body: Data(#"{"notificationMode":"code","clipboardPhoneToDesktop":false}"#.utf8),
                    sourceHost: "192.168.1.10")
                checks.append(setStatus == 200
                              && mm.settings.notificationMode == "code"
                              && !mm.settings.clipboardPhoneToDesktop
                              && TwinSettings.from(jsonData: setBody)?.notificationMode == "code")
                let (notifStatus, notifBody) = mm.routeReceiver(
                    head: head("POST", "/v1/notifications"),
                    body: Data(#"{"appName":"微信","packageName":"com.tencent.mm","title":"hi","text":"hello","isVerificationCode":false}"#.utf8),
                    sourceHost: "192.168.1.10")
                checks.append(notifStatus == 200
                              && String(data: notifBody, encoding: .utf8)?.contains("\"shown\":false") == true)
                let (clipStatus, clipBody) = mm.routeReceiver(
                    head: head("POST", "/v1/clipboard"),
                    body: Data(#"{"text":"secret"}"#.utf8),
                    sourceHost: "192.168.1.10")
                checks.append(clipStatus == 200
                              && String(data: clipBody, encoding: .utf8)?.contains("\"ignored\":true") == true)
                checks.append(mm.routeReceiver(head: head("POST", "/v1/unpair"),
                                               body: Data("{}".utf8),
                                               sourceHost: "192.168.1.10").0 == 200
                              && mm.pairedPhones.isEmpty)
                // 伴侣配对 /v1/pair：错码 403、成功 200 带 token、复用 401、
                // 非局域网 403、过期 401、失败 5 次作废后正确码也 403
                mm.deviceSerial = "route-test-serial"  // 避免成功后启无线调试浏览
                @MainActor func pair(_ code: String, source: String = "192.168.1.250")
                    -> (Int, String) {
                    let body = Data("""
                    {"code":"\(code)","phoneName":"测试手机",\
                    "phoneHost":"192.168.1.250","phonePort":49322}
                    """.utf8)
                    let (status, data) = mm.routeReceiver(
                        head: head("POST", "/v1/pair", token: nil),
                        body: body, sourceHost: source)
                    return (status, String(data: data, encoding: .utf8) ?? "")
                }
                mm.companionChallenge = DesktopPairingChallenge(code: "123456",
                                                                now: Date())
                let wrong = pair("000000")
                checks.append(wrong.0 == 403 && wrong.1.contains("pairing_invalid"))
                let pairedOK = pair("123456")
                checks.append(pairedOK.0 == 200 && pairedOK.1.contains("\"token\"")
                              && pairedOK.1.contains("\"desktopName\"")
                              && mm.pairedPhones.count == 1
                              && mm.pairedPhones.first?.phoneHost == "192.168.1.250"
                              && (mm.pairedPhones.first?.token.count ?? 0) == 64)
                let reused = pair("123456")
                checks.append(reused.0 == 401 && reused.1.contains("pairing_expired"))
                checks.append(pair("123456", source: "8.8.8.8").0 == 403)
                var expiredChallenge = DesktopPairingChallenge(code: "123456",
                                                               now: Date())
                expiredChallenge.expiresAt = Date().addingTimeInterval(-1)
                mm.companionChallenge = expiredChallenge
                checks.append(pair("123456").0 == 401)
                mm.companionChallenge = DesktopPairingChallenge(code: "123456",
                                                                now: Date())
                var lastStatus = 0
                var lastBody = ""
                for _ in 1...5 { (lastStatus, lastBody) = pair("999999") }
                checks.append(lastStatus == 403
                              && lastBody.contains("too_many_attempts"))
                checks.append(pair("123456").0 == 403)
                return checks.allSatisfy { $0 }
            }
            print(ok ? "ROUTE-TEST PASS" : "ROUTE-TEST FAIL")
            exit(ok ? 0 : 1)
        }
        // 离线预览：PHONELINK_PREVIEW=/path.png 时渲染界面图后退出；
        // PHONELINK_PREVIEW_ONBOARDING=1 渲染新手引导弹窗，
        // PHONELINK_PREVIEW_BAR=1 渲染投屏底部栏（窄窗两行+折叠把手）
        if let path = ProcessInfo.processInfo.environment["PHONELINK_PREVIEW"] {
            Task { @MainActor in
                let env = ProcessInfo.processInfo.environment
                let renderer: ImageRenderer<AnyView>
                if env["PHONELINK_PREVIEW_ONBOARDING"] != nil {
                    renderer = ImageRenderer(content: AnyView(
                        OnboardingView(m: Model())))
                } else if env["PHONELINK_PREVIEW_BAR"] != nil {
                    let barModel = Model()
                    let screen = CGRect(x: 0, y: 0, width: 1440,
                                        height: 900)
                    renderer = ImageRenderer(content: AnyView(
                        HStack(alignment: .top, spacing: 18) {
                            // 竖屏投屏：底栏在下、侧栏在右，只图标，
                            // 不盖投屏画面
                            MirrorBarPreviewView(
                                m: barModel,
                                serial: "192.168.1.115:38183",
                                layout: mirrorBarLayout(
                                    windowFrame: CGRect(
                                        x: 100, y: 100, width: 300,
                                        height: 520),
                                    collapsed: false, screenFrame: screen))
                            VStack(spacing: 18) {
                                // 折叠细栏
                                MirrorBarPreviewView(
                                    m: barModel,
                                    serial: "192.168.1.115:38183",
                                    layout: mirrorBarLayout(
                                        windowFrame: CGRect(
                                            x: 100, y: 100, width: 300,
                                            height: 260),
                                        collapsed: true,
                                        screenFrame: screen))
                                // 全屏/贴边：底栏侧栏只压内侧边缘条
                                MirrorBarPreviewView(
                                    m: barModel,
                                    serial: "192.168.1.115:38183",
                                    layout: mirrorBarLayout(
                                        windowFrame: CGRect(
                                            x: 0, y: 0, width: 520,
                                            height: 300),
                                        collapsed: false,
                                        screenFrame: CGRect(
                                            x: 0, y: 0, width: 520,
                                            height: 300)))
                            }
                        }
                        .padding(16)
                        .background(Color(red: 0.20, green: 0.24,
                                          blue: 0.32))))
                } else {
                    renderer = ImageRenderer(content: AnyView(
                        ContentView(previewMode: true)))
                }
                // PHONELINK_PREVIEW_HOSTING=1：用真 NSHostingView 渲染
                // 再 cacheDisplay，Toggle/TextField 显示真样子；
                // ImageRenderer 对这两类控件只画黄色占位，给老板看
                // UI 时像坏了一样（2026-12-31 五页截图复现）。
                if env["PHONELINK_PREVIEW_HOSTING"] != nil,
                   env["PHONELINK_PREVIEW_ONBOARDING"] == nil,
                   env["PHONELINK_PREVIEW_BAR"] == nil {
                    let hosting = NSHostingView(
                        rootView: ContentView(previewMode: true))
                    hosting.frame = NSRect(x: 0, y: 0,
                                           width: 460, height: 1800)
                    hosting.appearance = NSAppearance(named: .aqua)
                    hosting.layoutSubtreeIfNeeded()
                    if let rep = hosting.bitmapImageRepForCachingDisplay(
                        in: hosting.bounds) {
                        rep.size = hosting.bounds.size
                        hosting.cacheDisplay(in: hosting.bounds, to: rep)
                        if let png = rep.representation(
                            using: .png, properties: [:]) {
                            try? png.write(
                                to: URL(fileURLWithPath: path))
                        }
                    }
                    exit(0)
                }
                renderer.scale = 2
                if let img = renderer.nsImage,
                   let tiff = img.tiffRepresentation,
                   let rep = NSBitmapImageRep(data: tiff),
                   let png = rep.representation(using: .png, properties: [:]) {
                    try? png.write(to: URL(fileURLWithPath: path))
                }
                exit(0)
            }
        }
    }
    var body: some Scene {
        WindowGroup("TwinLink") { ContentView() }
            .windowResizability(.contentSize)
    }
}
