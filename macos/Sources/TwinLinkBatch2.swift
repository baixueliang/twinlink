import SwiftUI
import AppKit
import Network
import CoreWLAN
import Vision
import Security
import UniformTypeIdentifiers

// 第二批改造新增能力：按钮反馈任务态、统一发送框（自动判断+回执+暂存）、
// 热点直连（NEHotspotConfigurationManager + 降级引导）、用户可配置代理
// （只影响 TwinLink 联网，密码存钥匙串）、USB 转无线、已配对重连。

struct SendReceipt: Identifiable {
    let id = UUID()
    var text: String
    var ok: Bool
    var pending: Bool = false
}

extension Model {
    // MARK: 按钮反馈（执行中转圈/防重复点/长任务进度/重要结果系统通知）

    /// 开始一个任务；已在跑返回 false（防重复点）。
    @discardableResult
    func beginTask(_ key: String, _ label: String) -> Bool {
        if busyTasks[key] != nil { return false }
        busyTasks[key] = label
        return true
    }

    func endTask(_ key: String) {
        busyTasks.removeValue(forKey: key)
    }

    /// 重要结果：App 在后台时弹系统通知，在前台只靠 toast 不打扰。
    func notifyIfBackground(title: String, body: String) {
        if let app = NSApp, !app.isActive {
            postSystemNotification(title: title, body: body)
        }
    }

    func addReceipt(_ text: String, ok: Bool, pending: Bool = false) {
        sendReceipts.insert(SendReceipt(text: text, ok: ok, pending: pending),
                            at: 0)
        if sendReceipts.count > 4 {
            sendReceipts.removeLast(sendReceipts.count - 4)
        }
        log(text)
    }

    // MARK: 统一发送框（粘贴/拖入自动判断，见 SendCard）

    var anyChannelOnline: Bool { connected || !pairedPhones.isEmpty }

    /// 发送框文字入口：链接→手机浏览器，文字→剪贴板，热点码→引导。
    func sendBoxText(_ raw: String) {
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else {
            toast("先粘贴或输入要发的内容。", ok: false)
            return
        }
        switch sendKind(forText: text) {
        case .wifiCode:
            if let wifi = parseWifiQRCode(text) {
                hotspotSSID = wifi.ssid
                hotspotPassword = wifi.password
                addReceipt("这是热点码：已填到「连接 > 热点直连」，点加入就能连", ok: true)
                toast("识别到热点码，已填好热点名和密码，去「连接」页点加入。")
            }
        case .link:
            if connected {
                openURLOnPhone(text) { [weak self] ok in
                    self?.addReceipt(ok ? "已打开：链接已在手机浏览器打开"
                                        : "没打开：链接发送失败。下一步：确认手机在线、浏览器可用后重试",
                                     ok: ok)
                }
                sendText = ""
            } else if !pairedPhones.isEmpty {
                // 只有同步通道：链接进手机剪贴板，点开即可（不冒充已打开）
                sendClipboardText(text) { [weak self] ok in
                    self?.addReceipt(ok ? "已收到：链接已进手机剪贴板（投屏未连，点开即可）"
                                        : "没发成：手机没收到。下一步：确认手机 TwinLink 开着后重试",
                                     ok: ok)
                }
                sendText = ""
            } else {
                queuePendingSend(kind: "link", payload: text, label: "链接")
                sendText = ""
            }
        case .text:
            if !pairedPhones.isEmpty || connected {
                sendClipboardText(text) { [weak self] ok in
                    self?.addReceipt(ok ? "已收到：文字已进手机剪贴板"
                                        : "没发成：手机没收到。下一步：确认手机 TwinLink 开着后重试",
                                     ok: ok)
                }
                sendText = ""
            } else {
                queuePendingSend(kind: "text", payload: text,
                                 label: "文字（\(text.count) 字）")
                sendText = ""
            }
        }
    }

    /// 剪贴板 JPEG 类型（UTType public.jpeg，无现成 PasteboardType 常量）。
    static let pasteboardJPEGType =
        NSPasteboard.PasteboardType("public.jpeg")

    /// 剪贴板现在有什么（发送框 ⌘V 是否拦截、粘贴按钮发什么共用）。
    func currentPasteboardSendKind() -> PasteboardSendKind {
        let pb = NSPasteboard.general
        let fileURLs = (pb.readObjects(forClasses: [NSURL.self])
            as? [URL] ?? []).filter { $0.isFileURL }
        let text = pb.string(forType: .string) ?? ""
        return pasteboardSendKind(
            hasFileURLs: !fileURLs.isEmpty,
            hasPNG: pb.data(forType: .png) != nil,
            hasJPEG: pb.data(forType: Self.pasteboardJPEGType) != nil,
            hasOtherImage: pb.canReadObject(forClasses: [NSImage.self],
                                            options: nil),
            hasText: !text.trimmingCharacters(
                in: .whitespacesAndNewlines).isEmpty)
    }

    /// 发送框 ⌘V 拦截判定：图/文件自动发送，纯文字放行填进框里。
    func pasteboardHasFileOrImage() -> Bool {
        let kind = currentPasteboardSendKind()
        return kind != .text && kind != .none
    }

    /// 粘贴发送：剪贴板里有什么发什么。文件 URL 走现有文件发送
    /// 通道（handleDropped：APK 自动安装、图片进相册、其余进
    /// Download），PNG/JPEG 原始数据直发进相册，其他图片转 PNG，
    /// 文字/链接走发送框文字通道。读不出来/不存在如实 toast。
    func pasteIntoSendBox() {
        let pb = NSPasteboard.general
        if let last = lastPasteSend,
           last.changeCount == pb.changeCount,
           Date().timeIntervalSince(last.at) < 1 {
            return
        }
        lastPasteSend = (pb.changeCount, Date())
        switch currentPasteboardSendKind() {
        case .files:
            let urls = (pb.readObjects(forClasses: [NSURL.self])
                as? [URL] ?? []).filter { $0.isFileURL }
            var seen = Set<String>()
            var valid: [URL] = []
            var invalid: [String] = []
            for url in urls where seen.insert(url.path).inserted {
                var isDir: ObjCBool = false
                if FileManager.default.fileExists(
                    atPath: url.path, isDirectory: &isDir),
                   !isDir.boolValue {
                    valid.append(url)
                } else {
                    invalid.append(url.lastPathComponent)
                }
            }
            if !invalid.isEmpty {
                let names = invalid.joined(separator: "、")
                addReceipt("没发成：\(names) 是文件夹或已不存在，没往手机传。下一步：复制单个文件再粘贴",
                           ok: false)
                toast("有 \(invalid.count) 个没发成（文件夹或文件已不存在）：\(names)。下一步：复制单个文件再粘贴。",
                      ok: false)
            }
            if !valid.isEmpty { handleDropped(valid) }
        case .pngImage:
            sendPasteboardImageData(pb.data(forType: .png),
                                    label: "粘贴的图片.png")
        case .jpegImage:
            sendPasteboardImageData(
                pb.data(forType: Self.pasteboardJPEGType),
                label: "粘贴的图片.jpg")
        case .otherImage:
            if let img = NSImage(pasteboard: pb),
               let tiff = img.tiffRepresentation,
               let rep = NSBitmapImageRep(data: tiff),
               let png = rep.representation(using: .png,
                                            properties: [:]) {
                sendImageData(png, label: "粘贴的图片.png")
            } else {
                pasteImageFailed()
            }
        case .text:
            if let text = pb.string(forType: .string) {
                sendBoxText(text)
            }
        case .none:
            toast("Mac 剪贴板里没有可发的内容。先复制链接、文字、图片或文件，再点粘贴发送。",
                  ok: false)
        }
    }

    private func sendPasteboardImageData(_ data: Data?, label: String) {
        guard let data = data, !data.isEmpty,
              NSBitmapImageRep(data: data) != nil else {
            pasteImageFailed()
            return
        }
        sendImageData(data, label: label)
    }

    private func pasteImageFailed() {
        addReceipt("没发成：剪贴板里的图片读不出来，没往手机传。下一步：重新复制图片再粘贴",
                   ok: false)
        toast("剪贴板里的图片读不出来，没发送。下一步：重新复制图片再粘贴。",
              ok: false)
    }

    /// 「发图片」入口：系统选择器限图片类型、可多选，选完进相册
    /// （二维码图自动识别），与粘贴/拖入发送框并存。
    func pickAndSendImages() {
        pickAndSend(imagesOnly: true)
    }

    /// 「发文件」入口：任意文件、可多选，选完进手机 Download。
    func pickAndSendFiles() {
        pickAndSend(imagesOnly: false)
    }

    private func pickAndSend(imagesOnly: Bool) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = true
        panel.canChooseDirectories = false
        panel.canChooseFiles = true
        if imagesOnly {
            panel.allowedContentTypes = [.image]
            panel.title = "选要发到手机的图片（可多选）"
            panel.prompt = "发图片"
        } else {
            panel.title = "选要发到手机的文件（可多选）"
            panel.prompt = "发文件"
        }
        NSApp.activate(ignoringOtherApps: true)
        guard panel.runModal() == .OK, !panel.urls.isEmpty else { return }
        sendFilesUnified(panel.urls)
    }

    /// 拖入文件统一入口：图片→相册（二维码图识别跳转），其余→Download。
    func sendFilesUnified(_ urls: [URL]) {
        for url in urls {
            if isImageFileName(url.lastPathComponent) {
                if let data = try? Data(contentsOf: url), !data.isEmpty {
                    sendImageData(data, label: url.lastPathComponent)
                } else if (try? Data(contentsOf: url))?.isEmpty == true {
                    addReceipt("没发成：\(url.lastPathComponent) 是 0 字节空文件，没往手机传。下一步：换一张完整的图再发",
                               ok: false)
                } else {
                    addReceipt("没发成：\(url.lastPathComponent) 读不出来。下一步：换个文件再试",
                               ok: false)
                }
            } else if anyChannelOnline {
                sendFileToPhone(url)
            } else {
                queuePendingSend(kind: "file", payload: url.path,
                                 label: url.lastPathComponent)
            }
        }
    }

    /// 图片：先本地识别二维码（链接直接手机打开），图片本身进相册。
    /// 优先走同步通道 /v1/files（手机存相册并回 qrContent），
    /// 没配对时走 adb 推 DCIM。都不在线则暂存到临时文件排队。
    func sendImageData(_ data: Data, label: String) {
        guard !data.isEmpty else {
            addReceipt("没发成：\(label) 是空的（0 字节），没往手机传。下一步：换一张完整的图再发",
                       ok: false)
            toast("图片是空的，没发送。换一张完整的图再试。", ok: false)
            return
        }
        guard anyChannelOnline else {
            let tmp = FileManager.default.temporaryDirectory
                .appendingPathComponent("TwinLink-send-\(Int(Date().timeIntervalSince1970)).png")
            try? data.write(to: tmp)
            queuePendingSend(kind: "file", payload: tmp.path, label: label)
            return
        }
        guard beginTask("sendImage", "正在发图片…") else {
            toast("上一张图还在发，稍等一下。", ok: false)
            return
        }
        // 本地先解码：二维码链接不等上传就能在手机打开
        var qrPayload: String? = nil
        if let rep = NSBitmapImageRep(data: data), let cg = rep.cgImage {
            let req = VNDetectBarcodesRequest()
            req.symbologies = [.qr]
            try? VNImageRequestHandler(cgImage: cg, options: [:]).perform([req])
            qrPayload = req.results?.first?.payloadStringValue
        }
        if let payload = qrPayload, !payload.isEmpty {
            if sendKind(forText: payload) == .link && connected {
                openURLOnPhone(payload) { [weak self] ok in
                    self?.addReceipt(ok ? "已打开：识别到二维码，链接已在手机打开"
                                        : "识别到二维码但没打开。下一步：确认手机在线后重试",
                                     ok: ok)
                }
            } else if parseWifiQRCode(payload) != nil {
                sendBoxText(payload)
            } else {
                sendClipboardText(payload) { [weak self] ok in
                    self?.addReceipt(ok ? "已收到：识别到二维码，内容已进手机剪贴板"
                                        : "识别到二维码但没发成。下一步：确认手机在线后重试",
                                     ok: ok)
                }
            }
        }
        let name = label.hasSuffix(".png") || label.contains(".")
            ? label : label + ".png"
        if let phone = currentPaired {
            uploadToPhone(data: data, filename: name, phone: phone) {
                [weak self] ok, savedTo, _ in
                guard let self = self else { return }
                self.endTask("sendImage")
                self.addReceipt(ok ? "已收到：图片已进手机\(savedTo == "gallery" ? "相册" : " Download")"
                                   : "没发成：图片上传失败。下一步：确认手机 TwinLink 开着后重试",
                                ok: ok)
                if ok { self.toast("图片已发到手机相册") }
            }
        } else if let serial = deviceSerial {
            DispatchQueue.global().async {
                let tmp = FileManager.default.temporaryDirectory
                    .appendingPathComponent(name)
                try? data.write(to: tmp)
                _ = runCmd(ADB, ["-s", serial, "shell", "mkdir", "-p",
                                 "/sdcard/DCIM/TwinLink"])
                let pushed = self.pushVerified(
                    serial: serial, localPath: tmp.path,
                    remotePath: "/sdcard/DCIM/TwinLink/\(name)")
                if pushed {
                    _ = runCmd(ADB, ["-s", serial, "shell", "am", "broadcast",
                                     "-a", "android.intent.action.MEDIA_SCANNER_SCAN_FILE",
                                     "-d", "file:///sdcard/DCIM/TwinLink/\(name)"])
                }
                try? FileManager.default.removeItem(at: tmp)
                Task { @MainActor in
                    self.endTask("sendImage")
                    self.addReceipt(pushed ? "已收到：图片已进手机相册"
                                           : "没发成：图片没传完整（已自动重试一次，手机上空文件已删）。下一步：确认手机在线后重新发送",
                                    ok: pushed)
                }
            }
        } else {
            endTask("sendImage")
        }
    }

    /// 普通文件：优先同步通道（手机存 Download），否则 adb push。
    func sendFileToPhone(_ url: URL) {
        if let phone = currentPaired,
           let data = try? Data(contentsOf: url) {
            let key = "sendFile-\(url.path)"
            guard beginTask(key, "正在发文件…") else { return }
            progressLabel = "正在发到手机：\(url.lastPathComponent)"
            uploadToPhone(data: data, filename: url.lastPathComponent,
                          phone: phone) { [weak self] ok, _, _ in
                guard let self = self else { return }
                self.endTask(key)
                self.progressLabel = ""
                self.addReceipt(ok ? "已收到：\(url.lastPathComponent) 已进手机 Download"
                                   : "没发成：\(url.lastPathComponent) 上传失败。下一步：确认手机 TwinLink 开着后重试",
                                ok: ok)
                if ok {
                    self.toast("已传到手机 Download：\(url.lastPathComponent)")
                    self.notifyIfBackground(
                        title: "文件已发到手机",
                        body: "\(url.lastPathComponent) 已进手机 Download。")
                }
            }
        } else {
            pushFiles([url])
        }
    }

    /// POST /v1/files 原始字节流（协议：X-TwinLink-Filename 头）。
    /// 完整性：空数据不发；响应带 size 必须与发出字节相等才算
    /// 成功（1661.jpg 0 字节坑）；失败/大小对不上自动重试一次，
    /// 再不过如实报失败让用户重发，不假装已收到。
    func uploadToPhone(data: Data, filename: String, phone: PairedPhone,
                       attempt: Int = 1,
                       done: @escaping @MainActor (Bool, String, String) -> Void) {
        guard !data.isEmpty else {
            Task { @MainActor in done(false, "", "") }
            return
        }
        let hostPart = phone.phoneHost.contains(":")
            ? "[\(phone.phoneHost)]" : phone.phoneHost
        guard let url = URL(string: "http://\(hostPart):\(phone.phonePort)/v1/files")
        else {
            Task { @MainActor in done(false, "", "") }
            return
        }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.httpBody = data
        req.timeoutInterval = 120
        req.setValue("Bearer \(phone.token)", forHTTPHeaderField: "Authorization")
        let encoded = filename.addingPercentEncoding(
            withAllowedCharacters: .alphanumerics) ?? filename
        req.setValue(encoded, forHTTPHeaderField: "X-TwinLink-Filename")
        req.setValue(isImageFileName(filename) ? "image/png"
                     : "application/octet-stream",
                     forHTTPHeaderField: "Content-Type")
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 120
        config.timeoutIntervalForResource = 180
        config.connectionProxyDictionary = proxyDictionary(forHost: phone.phoneHost)
        let session = URLSession(configuration: config)
        session.dataTask(with: req) { respData, response, _ in
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            var savedTo = ""
            var qr = ""
            var responseSize: Int? = nil
            if let respData = respData,
               let obj = (try? JSONSerialization.jsonObject(with: respData))
                   as? [String: Any] {
                savedTo = obj["savedTo"] as? String ?? ""
                qr = obj["qrContent"] as? String ?? ""
                responseSize = (obj["size"] as? NSNumber)?.intValue
            }
            let ok = status == 200 && uploadResponseSizeOK(
                sentBytes: data.count, responseSize: responseSize)
            session.finishTasksAndInvalidate()
            if !ok && shouldRetryTransfer(afterAttempt: attempt) {
                Task { @MainActor in
                    self.log("\(filename) 没传完整（状态 \(status)），自动重试一次…")
                    self.uploadToPhone(data: data, filename: filename,
                                       phone: phone, attempt: attempt + 1,
                                       done: done)
                }
                return
            }
            Task { @MainActor in done(ok, savedTo, qr) }
        }.resume()
    }

    // MARK: 暂存队列（不在线先存，上线自动发）

    static func loadPendingSends() -> [PendingSend] {
        guard let data = UserDefaults.standard.data(forKey: "pendingSends"),
              let list = try? JSONDecoder().decode([PendingSend].self, from: data)
        else { return [] }
        return list
    }

    func persistPendingSends() {
        if let data = try? JSONEncoder().encode(pendingSends) {
            UserDefaults.standard.set(data, forKey: "pendingSends")
        }
    }

    func queuePendingSend(kind: String, payload: String, label: String) {
        pendingSends.append(PendingSend(
            id: UUID().uuidString, kind: kind, payload: payload, label: label,
            queuedAt: Date().timeIntervalSince1970))
        persistPendingSends()
        addReceipt("不在线已暂存：\(label)，手机上线自动发", ok: true, pending: true)
        toast("手机不在线，\(label) 已暂存，上线自动发。")
    }

    /// 通道上线时调用：把暂存逐条发出（文件已不存在的如实报失败并丢弃）。
    func flushPendingSends() {
        guard anyChannelOnline, !pendingSends.isEmpty,
              busyTasks["flushPending"] == nil else { return }
        let queue = pendingSends
        pendingSends = []
        persistPendingSends()
        _ = beginTask("flushPending", "正在补发暂存内容…")
        addReceipt("手机上线，正在补发暂存的 \(queue.count) 条", ok: true)
        for item in queue {
            switch item.kind {
            case "link", "text":
                sendBoxText(item.payload)
            case "file":
                let url = URL(fileURLWithPath: item.payload)
                if FileManager.default.fileExists(atPath: url.path) {
                    sendFilesUnified([url])
                } else {
                    addReceipt("没发成：暂存的 \(item.label) 文件已不在原处。下一步：重新拖一次",
                               ok: false)
                }
            default:
                break
            }
        }
        endTask("flushPending")
    }

    // MARK: 热点直连（Mac 加入手机热点；系统必弹确认，不能静默切换）

    /// 申请加入热点。注意：NEHotspotConfigurationManager 在 macOS 上不可用
    /// （iOS 专属，SDK 标注 API_UNAVAILABLE(macos)），Mac 走 CoreWLAN
    /// 扫描+associate，失败再试 networksetup，最后降级图文引导手动选网络。
    /// 加入会断开原 Wi-Fi，所以只在用户点按钮时执行。
    func joinHotspot() {
        let ssid = hotspotSSID.trimmingCharacters(in: .whitespaces)
        guard !ssid.isEmpty else {
            hotspotStatus = "先填手机热点名（手机 TwinLink「热点直连」里显示，或粘贴热点码自动填）。"
            return
        }
        guard !hotspotJoining else { return }
        hotspotJoining = true
        hotspotStatus = "正在加入「\(ssid)」…系统可能弹确认或钥匙串提示，点允许才连。"
        let password = hotspotPassword
        DispatchQueue.global().async {
            var failure = ""
            var joined = false
            // 路径 1：CoreWLAN 扫描同名网络并 associate
            if let interface = CWWiFiClient.shared().interface() {
                if interface.ssid() == ssid {
                    joined = true
                } else {
                    do {
                        let networks = try interface.scanForNetworks(withName: ssid)
                        if let network = networks.first {
                            try interface.associate(to: network,
                                                    password: password.isEmpty
                                                        ? nil : password)
                            joined = true
                        } else {
                            failure = "没扫到「\(ssid)」，确认手机热点开着、离得不远"
                        }
                    } catch {
                        failure = error.localizedDescription
                    }
                }
            }
            // 路径 2：networksetup 直接指定网络（CoreWLAN 被权限拦时兜底）
            if !joined {
                let (_, portsOut) = runCmd(NETWORKSETUP,
                                           ["-listallhardwareports"])
                var device = "en0"
                var lastWasWifi = false
                for line in portsOut.split(separator: "\n") {
                    if line.contains("Hardware Port:") {
                        lastWasWifi = line.contains("Wi-Fi")
                            || line.contains("AirPort")
                    } else if lastWasWifi, line.hasPrefix("Device:") {
                        device = line.dropFirst(7)
                            .trimmingCharacters(in: .whitespaces)
                        lastWasWifi = false
                    }
                }
                var args = ["-setairportnetwork", device, ssid]
                if !password.isEmpty { args.append(password) }
                let (rc, out) = runCmd(NETWORKSETUP, args)
                if rc == 0 && !out.lowercased().contains("error")
                    && !out.lowercased().contains("failed") {
                    // 等几秒核对当前网络（拿不到 SSID 时靠扫描结果判断）
                    for _ in 0..<6 {
                        Thread.sleep(forTimeInterval: 1)
                        if CWWiFiClient.shared().interface()?.ssid() == ssid {
                            joined = true
                            break
                        }
                        let (_, cur) = runCmd(NETWORKSETUP,
                                              ["-getairportnetwork", device])
                        if cur.contains(ssid) { joined = true; break }
                    }
                    if !joined && failure.isEmpty {
                        failure = "系统没确认连上，可能密码不对或热点没开"
                    }
                } else if failure.isEmpty {
                    failure = out.trimmingCharacters(
                        in: .whitespacesAndNewlines)
                }
            }
            let didJoin = joined
            let reason = failure
            Task { @MainActor in
                self.hotspotJoining = false
                if didJoin {
                    self.hotspotStatus = "已加入「\(ssid)」，正在扫描手机…"
                    self.toast("已连上手机热点，正在扫描手机")
                    self.afterHotspotJoined()
                } else {
                    self.hotspotStatus = humanErrorText(reason, context: .hotspot)
                        + "手动连法：点屏幕右上角 Wi-Fi 图标，选「\(ssid)」"
                        + (password.isEmpty ? "" : "，密码填上面这一串")
                        + "；连上后回来点「我已连上，开始扫描」。"
                    self.log("热点自动加入失败，已降级手动引导。")
                }
            }
        }
    }

    /// 连上热点后自动扫描 + 自动重连两条通道。
    func afterHotspotJoined() {
        startDiscovery()
        autoReconnect()
        startConnectBrowser()
        refresh()
        // 热点刚连上时地址还没稳，隔几秒再扫两轮
        for delay in [4.0, 10.0] {
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                guard let self = self else { return }
                self.startDiscovery()
                self.refresh()
                if self.connected || !self.discovered.isEmpty {
                    self.hotspotStatus = "已连上热点并找到手机，在上面「扫描手机」里点连接。"
                }
            }
        }
    }

    /// 打开系统 Wi-Fi 设置（手动选网络降级路径）。
    func openWifiSettings() {
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.network") {
            NSWorkspace.shared.open(url)
        }
    }

    // MARK: USB 转无线（插线时一键，拔线后同 Wi-Fi 可投屏）

    func usbToWireless() {
        guard let serial = deviceSerial, connType == "USB" else {
            toast("先用 USB 连上手机，再转无线。", ok: false)
            return
        }
        guard beginTask("usbWifi", "正在转无线…") else { return }
        DispatchQueue.global().async {
            let (_, routeOut) = runCmd(ADB, ["-s", serial, "shell",
                                             "ip", "route"])
            // default via 192.168.1.1 dev wlan0 proto dhcp src 192.168.1.10
            var phoneIP = ""
            for line in routeOut.split(separator: "\n") where line.contains("src") {
                let parts = line.split(separator: " ").map(String.init)
                if let i = parts.firstIndex(of: "src"), i + 1 < parts.count {
                    phoneIP = parts[i + 1]
                }
            }
            guard !phoneIP.isEmpty else {
                Task { @MainActor in
                    self.endTask("usbWifi")
                    self.toast("没拿到手机 Wi-Fi 地址：确认手机连着 Wi-Fi 后再试。", ok: false)
                }
                return
            }
            _ = runCmd(ADB, ["-s", serial, "tcpip", "5555"])
            Thread.sleep(forTimeInterval: 1.5)
            let (_, out) = runCmd(ADB, ["connect", "\(phoneIP):5555"], timeout: 10)
            Task { @MainActor in
                self.endTask("usbWifi")
                if out.lowercased().contains("connected") {
                    self.toast("已转无线（\(phoneIP)），拔线也能投屏了")
                    self.refresh()
                } else {
                    self.toast("转无线没成功：\(humanErrorText(out, context: .connect)) 保持插线也能正常用。",
                               ok: false)
                }
            }
        }
    }

    // MARK: 已配对记录重连

    func reconnectPaired(_ phone: PairedPhone) {
        currentPairedHost = phone.phoneHost
        persistPairedPhones()
        let key = "reconnect-\(phone.phoneHost)"
        guard beginTask(key, "正在重连…") else { return }
        httpRequest(method: "GET", host: phone.phoneHost, port: phone.phonePort,
                    path: "/v1/settings", token: phone.token, body: nil,
                    timeout: 6) { [weak self] status, _, _ in
            guard let self = self else { return }
            self.endTask(key)
            if status == 200 {
                self.toast("已重连 \(phone.phoneName)，同步通道通了")
                self.flushPendingSends()
                if !self.connected { self.startConnectBrowser() }
            } else {
                self.toast("没连上 \(phone.phoneName)：确认手机 TwinLink 开着、同 Wi-Fi，或去「扫描手机」重新连接。",
                           ok: false)
            }
        }
    }

    // MARK: 用户可配置代理（只影响 TwinLink 联网；密码存钥匙串）

    static func loadProxyConfig() -> ProxyConfig {
        guard let data = UserDefaults.standard.data(forKey: "proxyConfig"),
              let config = ProxyConfig.from(jsonData: data)
        else { return ProxyConfig() }
        return config
    }

    func persistProxyConfig() {
        UserDefaults.standard.set(proxyConfig.jsonData(), forKey: "proxyConfig")
        saveProxyPasswordToKeychain()
    }

    private var proxyKeychainAccount: String {
        proxyConfig.username.isEmpty ? "twinlink-proxy" : proxyConfig.username
    }

    func saveProxyPasswordToKeychain() {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "com.twinlink.desktop.proxy",
            kSecAttrAccount as String: proxyKeychainAccount,
        ]
        SecItemDelete(query as CFDictionary)
        guard !proxyPassword.isEmpty else { return }
        var add = query
        add[kSecValueData as String] = Data(proxyPassword.utf8)
        SecItemAdd(add as CFDictionary, nil)
    }

    func loadProxyPasswordFromKeychain() {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "com.twinlink.desktop.proxy",
            kSecAttrAccount as String: proxyKeychainAccount,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var result: AnyObject?
        if SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
           let data = result as? Data {
            proxyPassword = String(data: data, encoding: .utf8) ?? ""
        }
    }

    /// 给 URLSession 的代理字典：配置开着且目标不在绕过列表才走代理，
    /// 否则明确直连（局域网默认直连，不被系统代理劫走）。
    func proxyDictionary(forHost host: String) -> [AnyHashable: Any] {
        let direct: [AnyHashable: Any] = [
            kCFNetworkProxiesHTTPEnable as String: 0,
            kCFNetworkProxiesHTTPSEnable as String: 0,
            kCFNetworkProxiesSOCKSEnable as String: 0,
        ]
        guard proxyConfig.isUsable,
              !shouldBypassProxy(host: host, bypass: proxyConfig.bypass)
        else { return direct }
        if proxyConfig.type == "socks5" {
            var dict: [AnyHashable: Any] = [
                kCFNetworkProxiesSOCKSEnable as String: 1,
                kCFNetworkProxiesSOCKSProxy as String: proxyConfig.host,
                kCFNetworkProxiesSOCKSPort as String: proxyConfig.port,
                kCFNetworkProxiesHTTPEnable as String: 0,
                kCFNetworkProxiesHTTPSEnable as String: 0,
            ]
            if !proxyConfig.username.isEmpty {
                dict["SOCKSProxyUsername"] = proxyConfig.username
                dict["SOCKSProxyPassword"] = proxyPassword
            }
            return dict
        }
        var dict: [AnyHashable: Any] = [
            kCFNetworkProxiesHTTPEnable as String: 1,
            kCFNetworkProxiesHTTPProxy as String: proxyConfig.host,
            kCFNetworkProxiesHTTPPort as String: proxyConfig.port,
            kCFNetworkProxiesHTTPSEnable as String: 1,
            kCFNetworkProxiesHTTPSProxy as String: proxyConfig.host,
            kCFNetworkProxiesHTTPSPort as String: proxyConfig.port,
            kCFNetworkProxiesSOCKSEnable as String: 0,
        ]
        if !proxyConfig.username.isEmpty {
            dict["HTTPProxyUsername"] = proxyConfig.username
            dict["HTTPProxyPassword"] = proxyPassword
            dict["HTTPSProxyUsername"] = proxyConfig.username
            dict["HTTPSProxyPassword"] = proxyPassword
        }
        return dict
    }

    /// 一键导入系统代理到 TwinLink 配置（只填配置，不改系统）。
    func importSystemProxy() {
        guard let candidate = systemProxyCandidate else { return }
        proxyConfig.type = candidate.type
        proxyConfig.host = candidate.host
        proxyConfig.port = candidate.port
        proxyConfig.enabled = true
        persistProxyConfig()
        proxyTestStatus = "已导入系统代理 \(candidate.host):\(candidate.port)，点「测试代理」确认能用。"
        toast("已导入系统代理到 TwinLink")
    }

    /// 测试代理：直连代理端口发协议握手，即时反馈通不通、要不要账号。
    func testProxy() {
        let config = proxyConfig
        if let problem = config.problem, config.enabled {
            proxyTestStatus = "没法测：\(problem)。"
            return
        }
        guard !config.host.isEmpty else {
            proxyTestStatus = "先填代理地址和端口，再点测试。"
            return
        }
        guard !proxyTesting else { return }
        proxyTesting = true
        proxyTestStatus = "正在测试 \(config.host):\(config.port)…"
        let host = NWEndpoint.Host(config.host)
        guard let port = NWEndpoint.Port(rawValue: UInt16(config.port)) else {
            proxyTesting = false
            proxyTestStatus = "端口不合法，填 1–65535。"
            return
        }
        let conn = NWConnection(host: host, port: port, using: .tcp)
        let username = config.username
        let password = proxyPassword
        let isSocks = config.type == "socks5"
        final class FinishBox: @unchecked Sendable {
            private let lock = NSLock()
            private var done = false
            func claim() -> Bool {
                lock.lock(); defer { lock.unlock() }
                if done { return false }
                done = true; return true
            }
        }
        let finishBox = FinishBox()
        let finish: @Sendable (String, Bool) -> Void = { [weak self] text, ok in
            guard finishBox.claim() else { return }
            conn.cancel()
            Task { @MainActor in
                guard let self = self else { return }
                self.proxyTesting = false
                self.proxyTestStatus = text
                self.toast(ok ? "代理测试通过" : "代理测试没通过，看设置页原因",
                           ok: ok)
            }
        }
        conn.stateUpdateHandler = { state in
            switch state {
            case .ready:
                let greeting: Data
                if isSocks {
                    greeting = Data([0x05, 0x02, 0x00, 0x02])  // 无认证/账密
                } else {
                    var head = "CONNECT example.com:443 HTTP/1.1\r\n"
                        + "Host: example.com:443\r\n"
                    if !username.isEmpty {
                        let auth = Data("\(username):\(password)".utf8)
                            .base64EncodedString()
                        head += "Proxy-Authorization: Basic \(auth)\r\n"
                    }
                    head += "\r\n"
                    greeting = Data(head.utf8)
                }
                conn.send(content: greeting, completion: .contentProcessed { _ in })
                conn.receive(minimumIncompleteLength: 1, maximumLength: 4096) {
                    data, _, _, _ in
                    guard let data = data, !data.isEmpty else {
                        finish("代理没回应：确认代理软件开着、地址端口没填错。", false)
                        return
                    }
                    if isSocks {
                        let bytes = [UInt8](data)
                        if bytes.count >= 2 && bytes[0] == 0x05 && bytes[1] != 0xFF {
                            finish(bytes[1] == 0x02
                                   ? "代理通了（需要账号密码，已按你填的准备）。"
                                   : "代理通了，不需要账号密码。",
                                   true)
                        } else {
                            finish("对方不像 SOCKS5 代理：确认类型选对、端口没填错。",
                                   false)
                        }
                    } else {
                        let text = String(data: data, encoding: .utf8) ?? ""
                        if text.contains(" 200") {
                            finish("代理通了，能正常转发。", true)
                        } else if text.contains(" 407") {
                            finish("代理要账号密码：填上账号密码再测。", false)
                        } else {
                            finish("代理拒绝了测试请求：确认类型选对、账号密码没填错，再测一次。",
                                   false)
                        }
                    }
                }
            case .failed(let error):
                finish("连不上代理：\(humanErrorText(error.localizedDescription, context: .proxy))",
                       false)
            default:
                break
            }
        }
        conn.start(queue: .global())
        DispatchQueue.global().asyncAfter(deadline: .now() + 8) {
            finish("测试超时（8 秒）：代理没回应，确认代理软件开着、地址端口没填错。",
                   false)
        }
    }
}
