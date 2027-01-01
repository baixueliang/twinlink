import SwiftUI
import AppKit
import Network
import Vision
import UserNotifications
import ApplicationServices
import Darwin

// 体验优化新增能力：同步设置、内嵌伴侣 receiver（49321）、自动发现连接、
// Toast、投屏窗口底部控制栏、快捷键、粘贴二维码、多设备、断线重连、新手引导。
// 协议口径见 docs/protocol.md（settings / connect-request / _twinlink._tcp）。

let DESKTOP_PORT: UInt16 = 49321
let PHONE_PORT: Int = 49322

struct ToastItem: Identifiable {
    let id = UUID()
    var text: String
    var ok: Bool
}

struct DiscoveredPhone: Identifiable {
    var id: String { name }
    var name: String
    var host: String = ""
    var port: Int = PHONE_PORT
}

struct AdbDevice: Identifiable {
    var id: String { serial }
    var serial: String
    var model: String
}

func desktopDisplayName() -> String {
    Host.current().localizedName ?? "Mac"
}

/// 本机局域网 IPv4（en0/en1 优先，其次任意私网地址）。
func lanIPv4() -> String {
    var ifaddr: UnsafeMutablePointer<ifaddrs>? = nil
    guard getifaddrs(&ifaddr) == 0, let first = ifaddr else { return "127.0.0.1" }
    defer { freeifaddrs(ifaddr) }
    var fallback: String? = nil
    var ptr: UnsafeMutablePointer<ifaddrs>? = first
    while let cur = ptr {
        let flags = Int32(cur.pointee.ifa_flags)
        if (flags & IFF_UP) != 0, (flags & IFF_LOOPBACK) == 0,
           let addr = cur.pointee.ifa_addr,
           addr.pointee.sa_family == UInt8(AF_INET) {
            var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            if getnameinfo(addr, socklen_t(addr.pointee.sa_len),
                           &host, socklen_t(host.count), nil, 0, NI_NUMERICHOST) == 0 {
                let ip = String(cString: host)
                let name = String(cString: cur.pointee.ifa_name)
                if isPrivateLANHost(ip) {
                    if name == "en0" || name == "en1" { return ip }
                    if fallback == nil { fallback = ip }
                }
            }
        }
        ptr = cur.pointee.ifa_next
    }
    return fallback ?? "127.0.0.1"
}

extension Model {
    // MARK: 持久化（设置 / 配对列表）

    static func loadSettings() -> TwinSettings {
        guard let data = UserDefaults.standard.data(forKey: "twinSettings"),
              let s = TwinSettings.from(jsonData: data) else { return TwinSettings() }
        return s
    }

    static func loadPairedPhones() -> [PairedPhone] {
        guard let data = UserDefaults.standard.data(forKey: "pairedPhones"),
              let list = try? JSONDecoder().decode([PairedPhone].self, from: data)
        else { return [] }
        return Array(list.prefix(4))
    }

    func persistSettings() {
        UserDefaults.standard.set(settings.jsonData(), forKey: "twinSettings")
    }

    func persistPairedPhones() {
        if let data = try? JSONEncoder().encode(pairedPhones) {
            UserDefaults.standard.set(data, forKey: "pairedPhones")
        }
        UserDefaults.standard.set(currentPairedHost, forKey: "currentPairedHost")
    }

    /// 当前设备的同步配对。投屏已连时只认与投屏同一台（host 对上）的
    /// 配对，对不上返回 nil——宁可提示补同步，也不把内容发到另一台。
    /// 投屏没连时用上次选中的配对设备。
    var currentPaired: PairedPhone? {
        if let serial = deviceSerial {
            let host = serialHostPart(serial)
            if let match = pairedPhones.first(where: { $0.phoneHost == host }) {
                return match
            }
            // USB serial 没有 host：按名字对当前设备行
            if let row = currentDeviceRow, row.syncPaired {
                return pairedPhones.first(where: { $0.phoneHost == row.host })
            }
            return nil
        }
        return pairedPhones.first(where: { $0.phoneHost == currentPairedHost })
            ?? pairedPhones.first
    }

    // MARK: Toast（界面小提示 + 记录页留痕）

    func toast(_ text: String, ok: Bool = true) {
        log(text)
        let item = ToastItem(text: text, ok: ok)
        toasts.append(item)
        if toasts.count > 3 { toasts.removeFirst(toasts.count - 3) }
        DispatchQueue.main.asyncAfter(deadline: .now() + (ok ? 3.5 : 6.5)) { [weak self] in
            self?.toasts.removeAll(where: { $0.id == item.id })
        }
    }

    // MARK: 同步设置（改动持久化 + POST 给手机；收到手机推送更新 UI）

    /// 本地改设置：持久化、应用（剪贴板方向影响投屏参数）、同步给所有已配对手机。
    func updateSettings(_ mutate: (inout TwinSettings) -> Void) {
        let before = settings
        mutate(&settings)
        importantAppsText = settings.importantApps.joined(separator: ", ")
        persistSettings()
        if before.clipboardDesktopToPhone != settings.clipboardDesktopToPhone
            || before.clipboardPhoneToDesktop != settings.clipboardPhoneToDesktop {
            applyMirrorSettings()
        }
        pushSettingsToPhones()
    }

    /// 收到手机推送的 settings：合并、持久化、更新 UI，不回推（防环路）。
    func applyRemoteSettings(partialJSON data: Data) -> TwinSettings? {
        guard let merged = settings.merging(partialJSON: data) else { return nil }
        let before = settings
        settings = merged
        importantAppsText = settings.importantApps.joined(separator: ", ")
        persistSettings()
        if before.clipboardDesktopToPhone != settings.clipboardDesktopToPhone
            || before.clipboardPhoneToDesktop != settings.clipboardPhoneToDesktop {
            applyMirrorSettings()
        }
        log("已同步手机端的同步设置。")
        return settings
    }

    func pushSettingsToPhones() {
        guard !pairedPhones.isEmpty else { return }
        let body = settings.jsonData()
        for phone in pairedPhones {
            httpRequest(method: "POST", host: phone.phoneHost, port: phone.phonePort,
                        path: "/v1/settings", token: phone.token, body: body,
                        timeout: 10) { [weak self] status, _, _ in
                if status != 200 {
                    self?.log("同步设置到 \(phone.phoneName) 没成功：\(humanErrorText("HTTP \(status)", context: .sync))")
                }
            }
        }
    }

    /// 配对后先拉手机的设置采用（用户可能已在手机上改过），拉不到再推本机的。
    func syncSettingsAfterPairing(_ phone: PairedPhone) {
        httpRequest(method: "GET", host: phone.phoneHost, port: phone.phonePort,
                    path: "/v1/settings", token: phone.token, body: nil,
                    timeout: 10) { [weak self] status, data, _ in
            guard let self = self else { return }
            if status == 200, let data = data,
               let remote = TwinSettings.from(jsonData: data) {
                self.settings = remote
                self.importantAppsText = remote.importantApps.joined(separator: ", ")
                self.persistSettings()
                self.applyMirrorSettings()
                self.log("已采用 \(phone.phoneName) 的同步设置。")
            } else {
                self.pushSettingsToPhones()
            }
        }
    }

    // MARK: HTTP 客户端（局域网直连，绕过系统代理）

    func httpRequest(method: String, host: String, port: Int, path: String,
                     token: String?, body: Data?, timeout: TimeInterval,
                     done: @escaping @MainActor (Int, Data?, String?) -> Void) {
        let hostPart = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
        guard let url = URL(string: "http://\(hostPart):\(port)\(path)") else {
            Task { @MainActor in done(0, nil, "地址不合法") }
            return
        }
        var req = URLRequest(url: url)
        req.httpMethod = method
        req.httpBody = body
        req.timeoutInterval = timeout
        if let token = token {
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        if body != nil {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = timeout
        config.timeoutIntervalForResource = timeout + 5
        // 用户代理配置（默认关；局域网在绕过列表里直连，不被系统代理劫走）
        config.connectionProxyDictionary = proxyDictionary(forHost: host)
        let session = URLSession(configuration: config)
        session.dataTask(with: req) { data, response, error in
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            let errText = error?.localizedDescription
            Task { @MainActor in done(status, data, errText) }
            session.finishTasksAndInvalidate()
        }.resume()
    }
}

extension Model {
    // MARK: 内嵌 receiver（49321）：收通知/剪贴板/文件/settings
    // 现有 Mac App 原本没有内嵌服务（只有 Python 参考实现），这里最小内嵌：
    // NWListener + 手写 HTTP/1.1 解析（纯函数在 PureLogic，可测）。

    /// Agent 协议 /agent/v1/notifications 的数据源：最近 50 条通知缓存到
    /// ~/.twinlink/notifications.json（agent/core.mjs 独立服务读同一文件）。
    func cacheNotificationForAgent(appName: String, packageName: String,
                                   title: String, text: String) {
        let file = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".twinlink/notifications.json")
        var list: [[String: Any]] = []
        if let data = try? Data(contentsOf: file),
           let parsed = try? JSONSerialization.jsonObject(with: data),
           let existing = parsed as? [[String: Any]] {
            list = existing
        }
        list.append([
            "appName": appName,
            "packageName": packageName,
            "title": title,
            "text": text,
            "time": Int(Date().timeIntervalSince1970 * 1000),
        ])
        if list.count > 50 { list.removeFirst(list.count - 50) }
        try? FileManager.default.createDirectory(
            at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        if let data = try? JSONSerialization.data(withJSONObject: list) {
            try? data.write(to: file, options: .atomic)
        }
    }

    func startReceiver() {
        guard receiverListener == nil else { return }
        requestNotificationPermission()
        do {
            let listener = try NWListener(using: .tcp,
                                          on: NWEndpoint.Port(rawValue: DESKTOP_PORT)!)
            receiverListener = listener
            listener.stateUpdateHandler = { [weak self] state in
                Task { @MainActor in
                    switch state {
                    case .ready:
                        self?.receiverStatus = "接收服务运行中（端口 \(DESKTOP_PORT)）"
                    case .failed(let err):
                        self?.receiverStatus = "接收服务启动失败：\(humanErrorText(err.localizedDescription, context: .receiver))"
                        self?.receiverListener = nil
                    default: break
                    }
                }
            }
            listener.newConnectionHandler = { [weak self] conn in
                self?.handleReceiverConnection(conn)
            }
            listener.start(queue: .global())
        } catch {
            receiverStatus = "接收服务启动失败：\(humanErrorText(error.localizedDescription, context: .receiver))"
        }
    }

    nonisolated private func handleReceiverConnection(_ conn: NWConnection) {
        var sourceHostValue = ""
        if case let .hostPort(host, _) = conn.endpoint {
            sourceHostValue = "\(host)".replacingOccurrences(of: "%en0", with: "")
                .replacingOccurrences(of: "%en1", with: "")
        }
        let sourceHost = sourceHostValue
        conn.start(queue: .global())
        var buffer = Data()
        func receiveMore() {
            conn.receive(minimumIncompleteLength: 1, maximumLength: 256 * 1024) {
                [weak self] data, _, isComplete, error in
                if let data = data, !data.isEmpty { buffer.append(data) }
                if let head = parseHTTPRequestHead(buffer) {
                    let limit = head.path == "/v1/files" ? 200 * 1024 * 1024 : 256 * 1024
                    if head.contentLength > limit {
                        respond(conn, status: 413, code: "too_large", message: "请求体过大")
                        return
                    }
                    if httpRequestComplete(buffer) != nil {
                        let bodyStart = head.headerByteCount
                        let body = buffer.subdata(in: bodyStart..<(bodyStart + head.contentLength))
                        Task { @MainActor [weak self, sourceHost] in
                            guard let self = self else { conn.cancel(); return }
                            let (status, payload) = self.routeReceiver(
                                head: head, body: body, sourceHost: sourceHost)
                            respondData(conn, status: status, payload: payload)
                        }
                        return
                    }
                }
                if isComplete || error != nil {
                    conn.cancel()
                    return
                }
                receiveMore()
            }
        }
        receiveMore()
    }

    /// 路由（主线程执行，可直接改状态）。返回状态码与 JSON 响应体。
    func routeReceiver(head: HTTPRequestHead, body: Data,
                       sourceHost: String) -> (Int, Data) {
        func err(_ status: Int, _ code: String, _ message: String) -> (Int, Data) {
            let obj: [String: Any] = ["error": ["code": code, "message": message]]
            return (status, (try? JSONSerialization.data(withJSONObject: obj)) ?? Data())
        }
        func ok(_ obj: [String: Any]) -> (Int, Data) {
            (200, (try? JSONSerialization.data(withJSONObject: obj)) ?? Data())
        }
        guard isPrivateLANHost(sourceHost) else {
            return err(403, "forbidden_non_lan", "仅允许局域网连接")
        }
        if head.method == "GET" && head.path == "/v1/ping" {
            return ok(["app": "twinlink", "v": 1, "name": desktopDisplayName(),
                       "role": "desktop",
                       "time": Int(Date().timeIntervalSince1970 * 1000)])
        }
        // 伴侣配对：手机扫电脑二维码后 POST /v1/pair（免 token，靠 6 位码；
        // 非局域网来源已在上面拦掉）。与投屏的无线调试配对互不影响。
        if head.method == "POST" && head.path == "/v1/pair" {
            return handleDesktopPair(body: body, sourceHost: sourceHost)
        }
        let token = bearerToken(from: head.headers)
        guard let phone = pairedPhones.first(where: { $0.token == token && !token.isEmpty })
        else {
            return err(401, "unauthorized", "未配对或 token 无效")
        }
        switch (head.method, head.path) {
        case ("GET", "/v1/settings"):
            return (200, settings.jsonData())
        case ("POST", "/v1/settings"):
            guard let merged = applyRemoteSettings(partialJSON: body) else {
                return err(400, "bad_request", "settings JSON 不合法")
            }
            return (200, merged.jsonData())
        case ("POST", "/v1/notifications"):
            guard let obj = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any]
            else { return err(400, "bad_request", "通知 JSON 不合法") }
            let appName = obj["appName"] as? String ?? "手机通知"
            let pkg = obj["packageName"] as? String ?? ""
            let title = obj["title"] as? String ?? ""
            let text = obj["text"] as? String ?? ""
            let isCode = obj["isVerificationCode"] as? Bool ?? false
            let code = obj["verificationCode"] as? String ?? ""
            let show = settings.shouldShowNotification(packageName: pkg,
                                                       isVerificationCode: isCode)
            if show {
                if isCode && !code.isEmpty {
                    let pb = NSPasteboard.general
                    pb.clearContents()
                    pb.setString(code, forType: .string)
                    lastPasteboardChange = pb.changeCount
                    toast("验证码 \(code) 已复制（\(appName)）")
                }
                postSystemNotification(
                    title: title.isEmpty ? appName : "\(appName) · \(title)",
                    body: text)
                log("手机通知（\(appName)）：\(title) \(text)")
                cacheNotificationForAgent(appName: appName, packageName: pkg,
                                          title: title, text: text)
            } else {
                log("手机通知已按同步设置过滤（\(appName)）。")
            }
            return ok(["ok": true, "shown": show])
        case ("POST", "/v1/clipboard"):
            guard let obj = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any],
                  let text = obj["text"] as? String else {
                return err(400, "bad_request", "剪贴板 JSON 不合法")
            }
            guard settings.clipboardPhoneToDesktop else {
                log("收到手机剪贴板，但「手机→电脑」开关关着，未应用。")
                return ok(["ok": true, "ignored": true])
            }
            let pb = NSPasteboard.general
            pb.clearContents()
            pb.setString(text, forType: .string)
            lastPasteboardChange = pb.changeCount
            toast("已收到手机剪贴板（\(text.count) 字），直接粘贴可用")
            return ok(["ok": true])
        case ("POST", "/v1/files"):
            // 0 字节空文件不落盘（1661.jpg 坑）：直接报失败，
            // 手机端收到错误会提示重发，不留空文件冒充收到
            guard !body.isEmpty else {
                log("收到空文件（0 字节），已拒绝落盘。")
                return err(400, "empty_file",
                           "文件是空的（0 字节），请重新发送")
            }
            let rawName = head.headers["x-twinlink-filename"] ?? "未命名文件"
            let decoded = rawName.removingPercentEncoding ?? rawName
            let name = sanitizeReceiverFilename(decoded)
            let dir = FileManager.default.homeDirectoryForCurrentUser
                .appendingPathComponent("Downloads/TwinLink")
            try? FileManager.default.createDirectory(at: dir,
                                                     withIntermediateDirectories: true)
            var dest = dir.appendingPathComponent(name)
            if FileManager.default.fileExists(atPath: dest.path) {
                let stem = (name as NSString).deletingPathExtension
                let ext = (name as NSString).pathExtension
                let stamp = Int(Date().timeIntervalSince1970)
                dest = dir.appendingPathComponent(
                    ext.isEmpty ? "\(stem)-\(stamp)" : "\(stem)-\(stamp).\(ext)")
            }
            // 先写临时文件核大小，完整才挪到正式名；失败删临时，
            // 绝不在下载文件夹留 0 字节/残文件
            let tmpDest = dir.appendingPathComponent(
                ".\(dest.lastPathComponent).part-\(UUID().uuidString)")
            do {
                try body.write(to: tmpDest)
                let written = (try? FileManager.default
                    .attributesOfItem(atPath: tmpDest.path))?[.size]
                    as? NSNumber
                guard transferSizeMatches(
                    expected: Int64(body.count),
                    actual: written?.int64Value) else {
                    try? FileManager.default.removeItem(at: tmpDest)
                    return err(500, "incomplete",
                               "文件没收完整，请重新发送")
                }
                try FileManager.default.moveItem(at: tmpDest, to: dest)
                toast("已收到手机文件：\(dest.lastPathComponent)（存下载/TwinLink）")
                return ok(["savedAs": dest.lastPathComponent, "size": body.count])
            } catch {
                try? FileManager.default.removeItem(at: tmpDest)
                return err(500, "internal", "保存失败：\(humanErrorText(error.localizedDescription, context: .transfer))")
            }
        case ("POST", "/v1/unpair"):
            pairedPhones.removeAll(where: { $0.token == phone.token })
            if currentPairedHost == phone.phoneHost {
                currentPairedHost = pairedPhones.first?.phoneHost ?? ""
            }
            persistPairedPhones()
            toast("\(phone.phoneName) 已断开配对")
            return ok([:])
        default:
            return err(404, "not_found", "未知接口 \(head.method) \(head.path)")
        }
    }

    func requestNotificationPermission() {
        guard Bundle.main.bundleIdentifier != nil else { return }
        UNUserNotificationCenter.current()
            .requestAuthorization(options: [.alert, .sound]) { _, _ in }
    }

    func postSystemNotification(title: String, body: String) {
        guard Bundle.main.bundleIdentifier != nil else {
            toast("\(title)：\(body)")
            return
        }
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.sound = .default
        let req = UNNotificationRequest(identifier: UUID().uuidString,
                                        content: content, trigger: nil)
        UNUserNotificationCenter.current().add(req) { [weak self] error in
            if error != nil {
                Task { @MainActor in self?.toast("\(title)：\(body)") }
            }
        }
    }
}

private func respondData(_ conn: NWConnection, status: Int, payload: Data) {
    let reason = [200: "OK", 400: "Bad Request", 401: "Unauthorized",
                  403: "Forbidden", 404: "Not Found", 408: "Request Timeout",
                  413: "Payload Too Large", 500: "Internal Server Error"][status] ?? "OK"
    var head = "HTTP/1.1 \(status) \(reason)\r\n"
    head += "Content-Type: application/json; charset=utf-8\r\n"
    head += "Content-Length: \(payload.count)\r\n"
    head += "Connection: close\r\n\r\n"
    var data = Data(head.utf8)
    data.append(payload)
    conn.send(content: data, completion: .contentProcessed { _ in conn.cancel() })
}

private func respond(_ conn: NWConnection, status: Int, code: String, message: String) {
    let obj: [String: Any] = ["error": ["code": code, "message": message]]
    respondData(conn, status: status,
                payload: (try? JSONSerialization.data(withJSONObject: obj)) ?? Data())
}

extension Model {
    // MARK: 伴侣配对：电脑显示二维码，手机扫码连电脑（POST /v1/pair）
    // 与自动发现点连接、投屏扫码（无线调试）并存：三条路得到的伴侣 token
    // 等价，投屏通道仍走 adb。配对码只在用户点生成时生效，5 分钟过期、
    // 一次性、失败 5 次作废（状态机在 PureLogic.DesktopPairingChallenge）。

    /// 因进入「App 扫码」区自动刷新：补同步提示跳转、切回连接页、
    /// 点连接方式宫格都走这里，无条件换新码；一次跳转多入口触发时
    /// 2 秒内只刷一次（判定在 PureLogic，可测）。
    func refreshCompanionPairingOnEntry() {
        let now = Date()
        guard shouldRefreshCompanionPairingOnEntry(
            lastEntryRefreshAt: lastCompanionEntryRefreshAt, now: now)
        else { return }
        lastCompanionEntryRefreshAt = now
        refreshCompanionPairing()
    }

    /// 生成/刷新配对二维码：新码覆盖旧码（旧码立即失效），倒计时 5 分钟。
    func refreshCompanionPairing() {
        let code = pairingCode(fromRandomValue: Int.random(in: 0..<1_000_000))
        let host = lanIPv4()
        companionChallenge = DesktopPairingChallenge(code: code, now: Date())
        companionPairCode = code
        companionPairImage = makeQRImage(desktopPairingQRPayload(
            name: desktopDisplayName(), host: host,
            port: Int(DESKTOP_PORT), code: code))
        companionPairRemaining = Int(DesktopPairingChallenge.ttl)
        companionPairStatus = host == "127.0.0.1"
            ? "没拿到局域网 IP，检查 Mac 的 Wi-Fi 后点刷新；手机扫了也连不上这台电脑。"
            : "用手机 TwinLink 扫上面的码配对（\(host):\(DESKTOP_PORT)），5 分钟内有效。"
        log("伴侣配对二维码已生成，等待手机扫码（5 分钟内有效）。")
        companionPairTimer?.invalidate()
        companionPairTimer = Timer.scheduledTimer(withTimeInterval: 1,
                                                  repeats: true) { [weak self] _ in
            Task { @MainActor in self?.tickCompanionPairing() }
        }
    }

    private func tickCompanionPairing() {
        guard let challenge = companionChallenge else {
            companionPairTimer?.invalidate()
            companionPairTimer = nil
            return
        }
        companionPairRemaining = challenge.remainingSeconds(now: Date())
        if companionPairRemaining <= 0 {
            companionPairTimer?.invalidate()
            companionPairTimer = nil
            if !challenge.consumed && !challenge.voided {
                companionPairImage = nil
                companionPairCode = ""
                companionPairStatus = "配对码已过期，点「生成配对二维码」生成新的再扫。"
                log("伴侣配对码已过期。")
            }
        }
    }

    /// 处理 POST /v1/pair（主线程，receiver 路由调用）。
    /// 成功：生成 token 存配对列表（上限 4，同 host 替换、超限砍最旧，
    /// 与自动发现一致），toast + 同步 settings，返回 200 {token, desktopName}。
    /// 失败：401 pairing_expired / 403 pairing_invalid、too_many_attempts、
    /// forbidden_non_lan，响应体 {"error":{"code","message"}}。
    func handleDesktopPair(body: Data, sourceHost: String) -> (Int, Data) {
        func fail(_ status: Int, _ code: String, _ message: String) -> (Int, Data) {
            let obj: [String: Any] = ["error": ["code": code, "message": message]]
            return (status, (try? JSONSerialization.data(withJSONObject: obj)) ?? Data())
        }
        guard let request = parseDesktopPairRequest(body: body,
                                                    fallbackHost: sourceHost,
                                                    defaultPort: PHONE_PORT) else {
            // 没带 code / 坏 JSON：不计失败次数，避免局域网垃圾请求把码刷作废
            return fail(403, "pairing_invalid",
                        "请求格式错误：需要 JSON 带 code（6 位配对码）")
        }
        guard isPrivateLANHost(request.phoneHost) else {
            return fail(403, "forbidden_non_lan", "手机地址必须是局域网地址")
        }
        guard var challenge = companionChallenge else {
            return fail(401, PairAttemptOutcome.expired.errorCode,
                        PairAttemptOutcome.expired.message)
        }
        let outcome = challenge.attempt(submitted: request.code, now: Date())
        companionChallenge = challenge
        switch outcome {
        case .success:
            var rng = SystemRandomNumberGenerator()
            let token = hexToken(bytes: (0..<32).map { _ in
                UInt8.random(in: UInt8.min...UInt8.max, using: &rng)
            })
            let paired = PairedPhone(token: token, phoneHost: request.phoneHost,
                                     phonePort: request.phonePort,
                                     phoneName: request.phoneName)
            pairedPhones = upsertPairedPhone(pairedPhones, paired)
            currentPairedHost = request.phoneHost
            persistPairedPhones()
            companionPairTimer?.invalidate()
            companionPairTimer = nil
            companionPairImage = nil
            companionPairCode = ""
            companionPairRemaining = 0
            companionPairStatus =
                "已与 \(request.phoneName) 配对，通知/剪贴板同步可用。配对下一台点「生成配对二维码」。"
            toast("已连接 \(request.phoneName)，通知/剪贴板同步可用")
            notifyIfBackground(title: "手机已连接",
                               body: "\(request.phoneName) 同步通道已通，通知剪贴板可用。")
            flushPendingSends()
            syncSettingsAfterPairing(paired)
            // 伴侣配对不等于 adb 投屏通道：顺带启动无线调试自动连接
            if !connected { startConnectBrowser() }
            return (200, desktopPairSuccessBody(token: token,
                                                desktopName: desktopDisplayName()))
        case .invalid:
            companionPairStatus = "有一次配对码不正确（\(outcome.message)），二维码还有效。"
            log("伴侣配对失败：配对码不正确（\(request.phoneHost)）。")
            return fail(outcome.httpStatus, outcome.errorCode, outcome.message)
        case .expired, .tooManyAttempts:
            companionPairTimer?.invalidate()
            companionPairTimer = nil
            companionPairImage = nil
            companionPairCode = ""
            companionPairRemaining = 0
            companionPairStatus = outcome == .expired
                ? "配对码已过期或已使用，点「生成配对二维码」生成新的再扫。"
                : "配对失败次数过多，配对码已作废，点「生成配对二维码」生成新的再扫。"
            log("伴侣配对失败：\(outcome.message)（\(request.phoneHost)）。")
            return fail(outcome.httpStatus, outcome.errorCode, outcome.message)
        }
    }
}

extension Model {
    // MARK: 自动发现（NWBrowser 浏览 _twinlink._tcp）+ 点连接确认

    func startDiscovery() {
        twinBrowser?.cancel()
        let browser = NWBrowser(for: .bonjour(type: "_twinlink._tcp", domain: nil),
                                using: NWParameters())
        twinBrowser = browser
        browser.browseResultsChangedHandler = { [weak self] results, _ in
            var found: [(name: String, endpoint: NWEndpoint)] = []
            for result in results {
                if case let .service(name, _, _, _) = result.endpoint {
                    var display = name
                    if case let .bonjour(txt) = result.metadata,
                       let txtName = txt["name"], !txtName.isEmpty {
                        display = txtName
                    }
                    found.append((name: display, endpoint: result.endpoint))
                }
            }
            Task { @MainActor in self?.applyDiscovered(found) }
        }
        browser.stateUpdateHandler = { [weak self] state in
            if case .failed(let err) = state {
                Task { @MainActor in
                    self?.discoveryStatus = humanErrorText(err.localizedDescription, context: .discovery)
                }
            }
        }
        browser.start(queue: .main)
    }

    private func applyDiscovered(_ found: [(name: String, endpoint: NWEndpoint)]) {
        // 同一台手机多条广播（新旧地址、Bonjour 冲突后缀「 (2)」）
        // 按广播去重键只留一条，确保发现列表里一台只出现一次。
        var seenKeys = Set<String>()
        let dedupedFound = found.filter { item in
            let key = deviceBroadcastKey(item.name)
            return key.isEmpty || seenKeys.insert(key).inserted
        }
        let keys = Set(dedupedFound.map { deviceBroadcastKey($0.name) })
        discovered.removeAll(where: {
            !keys.contains(deviceBroadcastKey($0.name))
        })
        for item in dedupedFound {
            discoveredEndpoints[item.name] = item.endpoint
            if let i = discovered.firstIndex(where: {
                deviceBroadcastKey($0.name)
                    == deviceBroadcastKey(item.name)
            }) {
                discovered[i].name = item.name
            } else {
                discovered.append(DiscoveredPhone(name: item.name))
            }
            // 同名广播地址变了（旧广播残留）也要重新解析更新 host，
            // 不留旧地址冒充这台（第五批双 V2506A 残留根源之一）
            resolveEndpoint(item.endpoint) { [weak self] addr in
                guard let self = self, let addr = addr else { return }
                // fe80:: 链路本地地址无作用域不可路由，绝不覆盖已有可用地址
                guard isUsableConnectAddress(addr) else { return }
                // addr 形如 192.168.1.10:49322
                var host = addr
                var port = PHONE_PORT
                if let idx = addr.lastIndex(of: ":"),
                   let p = Int(addr[addr.index(after: idx)...]) {
                    host = String(addr[..<idx]).trimmingCharacters(
                        in: CharacterSet(charactersIn: "[]"))
                    port = p
                }
                if let i = self.discovered.firstIndex(where: {
                    deviceBroadcastKey($0.name)
                        == deviceBroadcastKey(item.name)
                }) {
                    self.discovered[i].host = host
                    self.discovered[i].port = port
                }
            }
        }
        discoveryStatus = discovered.isEmpty
            ? "正在找附近的手机…（手机打开 TwinLink 且同 Wi-Fi 时会自动出现）"
            : "发现 \(discovered.count) 台手机，点「连接」后在手机上确认。"
    }

    /// 点连接 → POST /v1/connect-request，等待手机弹确认（最长 60 秒）。
    func connectDiscovered(_ phone: DiscoveredPhone) {
        guard !phone.host.isEmpty, isUsableConnectAddress(phone.host) else {
            toast("还没拿到 \(phone.name) 的可用地址，正在重新找，稍等几秒再点。", ok: false)
            startDiscovery()
            return
        }
        guard connectingHost == nil else { return }
        connectingHost = phone.host
        discoveryStatus = "已向 \(phone.name) 发起连接，请在手机上点「允许」…"
        log("向 \(phone.name)（\(phone.host)）发起连接请求，等待手机确认。")
        let body = connectRequestBody(desktopName: desktopDisplayName(),
                                      desktopHost: lanIPv4(),
                                      desktopPort: Int(DESKTOP_PORT))
        httpRequest(method: "POST", host: phone.host, port: phone.port,
                    path: "/v1/connect-request", token: nil, body: body,
                    timeout: 65) { [weak self] status, data, errorText in
            guard let self = self else { return }
            self.connectingHost = nil
            switch connectOutcome(status: status, data: data ?? Data()) {
            case let .paired(token, phoneName, phonePort):
                let paired = PairedPhone(token: token, phoneHost: phone.host,
                                         phonePort: phonePort, phoneName: phoneName)
                self.pairedPhones = upsertPairedPhone(self.pairedPhones, paired)
                self.currentPairedHost = phone.host
                self.persistPairedPhones()
                self.discoveryStatus = "已与 \(phoneName) 配对。"
                self.toast("已连接 \(phoneName)，通知/剪贴板同步可用")
                self.notifyIfBackground(title: "手机已连接",
                                        body: "\(phoneName) 同步通道已通，通知剪贴板可用。")
                self.flushPendingSends()
                if !self.connected {
                    self.discoveryStatus = "同步已通。投屏还没连：正在自动找投屏通道，"
                        + "找不到就用下面「手机原生扫码」配一次，之后免扫。"
                }
                self.syncSettingsAfterPairing(paired)
                // 伴侣配对不等于 adb 投屏通道：顺带启动无线调试自动连接
                if !self.connected { self.startConnectBrowser() }
            case .rejected:
                self.discoveryStatus = "\(phone.name) 拒绝了连接。"
                self.toast("\(phone.name) 拒绝了连接", ok: false)
            case .timedOut:
                self.discoveryStatus = "等待 \(phone.name) 确认超时，再点一次连接。"
                self.toast("等待手机确认超时（60 秒）", ok: false)
            case let .failed(reason):
                let detail = humanErrorText(errorText ?? reason,
                                            context: .connect)
                self.discoveryStatus = "连接 \(phone.name) 失败：\(detail)"
                self.toast("连接失败：\(detail)", ok: false)
            }
        }
    }


    /// 手输手机同步码配对：手机 TwinLink「输入同步码」里展示
    /// 6 位码 + 手机地址，填到电脑这里 POST 手机 /v1/pair。
    /// （此前电脑只生成码让手机输、手机却没有输入框，手机展示
    /// 的码电脑也没处输，手动码双向死路，2027-01-01 真机实测。）
    func pairWithPhoneCode() {
        let host = syncCodePhoneIP.trimmingCharacters(in: .whitespaces)
        let code = syncCodeInput.trimmingCharacters(in: .whitespaces)
            .replacingOccurrences(of: " ", with: "")
        guard isPrivateLANHost(host) else {
            syncCodeStatus = "手机地址不对：填手机 TwinLink 同步码下方显示的局域网地址，如 192.168.1.100。"
            return
        }
        guard code.count == 6, code.allSatisfy({ $0.isNumber }) else {
            syncCodeStatus = "同步码是 6 位数字，在手机 TwinLink「输入同步码」里看，约 5 分钟内有效。"
            return
        }
        guard connectingHost == nil else { return }
        connectingHost = host
        syncCodeStatus = "正在用同步码与手机配对…"
        let obj: [String: Any] = ["code": code,
                                  "desktopName": desktopDisplayName(),
                                  "desktopHost": lanIPv4(),
                                  "desktopPort": Int(DESKTOP_PORT)]
        let body = (try? JSONSerialization.data(withJSONObject: obj))
            ?? Data("{}".utf8)
        httpRequest(method: "POST", host: host, port: PHONE_PORT,
                    path: "/v1/pair", token: nil, body: body,
                    timeout: 15) { [weak self] status, data, errorText in
            guard let self = self else { return }
            self.connectingHost = nil
            switch connectOutcome(status: status, data: data ?? Data()) {
            case let .paired(token, phoneName, phonePort):
                let paired = PairedPhone(token: token, phoneHost: host,
                                         phonePort: phonePort,
                                         phoneName: phoneName)
                self.pairedPhones = upsertPairedPhone(self.pairedPhones, paired)
                self.currentPairedHost = host
                self.persistPairedPhones()
                self.syncCodeStatus = "已与 \(phoneName) 配对，通知/剪贴板同步可用。"
                self.toast("已连接 \(phoneName)，通知/剪贴板同步可用")
                self.flushPendingSends()
                self.syncSettingsAfterPairing(paired)
                if !self.connected { self.startConnectBrowser() }
            case .rejected:
                self.syncCodeStatus = "同步码不正确或已过期：在手机上点「刷新同步码」换新码再输。"
            case .timedOut:
                self.syncCodeStatus = "手机没回应：确认手机 TwinLink 开着、和 Mac 同一个 Wi-Fi，再试一次。"
            case let .failed(reason):
                let detail = humanErrorText(errorText ?? reason,
                                            context: .connect)
                self.syncCodeStatus = "配对失败：\(detail) 同步码可能已过期，手机上刷新后再输。"
            }
        }
    }

    func removePaired(_ phone: PairedPhone) {
        httpRequest(method: "POST", host: phone.phoneHost, port: phone.phonePort,
                    path: "/v1/unpair", token: phone.token,
                    body: Data("{}".utf8), timeout: 5) { _, _, _ in }
        pairedPhones.removeAll(where: { $0.phoneHost == phone.phoneHost })
        if currentPairedHost == phone.phoneHost {
            currentPairedHost = pairedPhones.first?.phoneHost ?? ""
        }
        persistPairedPhones()
        toast("已移除配对：\(phone.phoneName)")
    }

    func selectPaired(_ phone: PairedPhone) {
        currentPairedHost = phone.phoneHost
        persistPairedPhones()
        toast("当前伴侣设备：\(phone.phoneName)")
    }

    // MARK: 多设备（adb）切换与独立投屏

    func selectAdbDevice(_ device: AdbDevice) {
        if let row = deviceRows.first(where: {
            $0.matchesSerial(device.serial)
        }) {
            selectDevice(row)
        } else {
            selectedSerial = device.serial
            UserDefaults.standard.set(device.serial, forKey: "selectedSerial")
            battery = batteryBySerial[device.serial]
            latencyMs = nil
            refresh()
        }
    }

    func toggleMirror(serial: String) {
        // 同一台双通道时投屏可能开在别名 serial 上：任一别名在投
        // 就停那条，别在主 serial 上再开一个窗口。
        let aliases = deviceRows.first(where: { $0.matchesSerial(serial) })?
            .serials ?? [serial]
        let running = aliases.filter { mirroringSerials.contains($0) }
        if running.isEmpty {
            launchScrcpy(serial: serial, recordPath: nil)
        } else {
            for alias in running { stopMirror(serial: alias) }
        }
    }

    // MARK: 剪贴板 电脑→手机（开关关时不发送）

    /// refresh 每 3 秒检查一次 Mac 剪贴板变化，自动发给当前配对手机。
    func checkDesktopClipboard() {
        let pb = NSPasteboard.general
        guard pb.changeCount != lastPasteboardChange else { return }
        lastPasteboardChange = pb.changeCount
        guard settings.clipboardDesktopToPhone, let phone = currentPaired,
              let text = pb.string(forType: .string),
              !text.isEmpty, text.count <= 100_000 else { return }
        postClipboard(text, to: phone, quiet: true)
    }

    /// 手动发文字到手机剪贴板（发送框/纯文字发送走这里），done 回报成败。
    func sendClipboardText(_ text: String,
                           done: (@MainActor (Bool) -> Void)? = nil) {
        guard settings.clipboardDesktopToPhone else {
            toast("「剪贴板同步」开关关着，未发送。在「同步」页打开剪贴板同步再试。",
                  ok: false)
            done?(false)
            return
        }
        if let phone = currentPaired {
            postClipboard(text, to: phone, quiet: false, done: done)
        } else if connected {
            // 没配对伴侣时退回 scrcpy 剪贴板同步：复制到 Mac 剪贴板
            let pb = NSPasteboard.general
            pb.clearContents()
            pb.setString(text, forType: .string)
            lastPasteboardChange = pb.changeCount
            toast("文字已复制到 Mac 剪贴板；投屏开着时手机上直接粘贴。配对同步后可直达手机。")
            done?(true)
        } else {
            done?(false)
        }
    }

    private func postClipboard(_ text: String, to phone: PairedPhone,
                               quiet: Bool,
                               done: (@MainActor (Bool) -> Void)? = nil) {
        let obj: [String: Any] = ["text": text,
                                  "sentAt": Int(Date().timeIntervalSince1970 * 1000)]
        let body = (try? JSONSerialization.data(withJSONObject: obj)) ?? Data()
        httpRequest(method: "POST", host: phone.phoneHost, port: phone.phonePort,
                    path: "/v1/clipboard", token: phone.token, body: body,
                    timeout: 10) { [weak self] status, _, _ in
            guard let self = self else { done?(false); return }
            if status == 200 {
                if !quiet { self.toast("剪贴板已发到 \(phone.phoneName)") }
                else { self.log("Mac 剪贴板已同步到 \(phone.phoneName)（\(text.count) 字）。") }
                done?(true)
            } else {
                if !quiet {
                    self.toast("剪贴板发送失败：\(humanErrorText("HTTP \(status)", context: .sync))",
                               ok: false)
                }
                done?(false)
            }
        }
    }

    // MARK: 自动重连排程（启动未连接/掉线都周期重试，退避不放弃）

    /// 排下一轮自动重连：5/10/20/30/60/120 秒退避循环封顶，没有次数上限
    /// （旧版最多 5 轮就死、启动未连接永不重试）。幂等：已有待跑
    /// 的排程不重复排；手动断开/已连上不排。
    func scheduleAutoReconnect() {
        guard shouldAutoReconnect(connected: connected,
                                  manualDisconnect: manualDisconnect,
                                  hasHistory: hasReconnectHistory),
              reconnectWorkItem == nil else { return }
        reconnectAttempts += 1
        let attempt = reconnectAttempts
        let delay = reconnectBackoffSeconds(attempt: attempt)
        if !pairingExpiredHint && !autoReconnectInFlight {
            reconnectStatus = "还没连上，\(Int(delay)) 秒后自动重试"
                + "（第 \(attempt) 轮）…"
        }
        let item = DispatchWorkItem { [weak self] in
            guard let self = self else { return }
            self.reconnectWorkItem = nil
            guard shouldAutoReconnect(
                connected: self.connected,
                manualDisconnect: self.manualDisconnect,
                hasHistory: self.hasReconnectHistory) else { return }
            self.log("自动重连第 \(attempt) 轮…")
            self.autoReconnect()
            self.startDiscovery()
            self.refresh()
            // autoReconnect 内部失败会再排；这里兜底防链断掉
            DispatchQueue.main.asyncAfter(deadline: .now() + 20) {
                [weak self] in
                guard let self = self, !self.connected else { return }
                self.scheduleAutoReconnect()
            }
        }
        reconnectWorkItem = item
        DispatchQueue.main.asyncAfter(deadline: .now() + delay,
                                      execute: item)
    }

    func cancelScheduledReconnect() {
        reconnectWorkItem?.cancel()
        reconnectWorkItem = nil
    }
}

extension Model {
    // MARK: 投屏一体控制（底部导航三键 + 侧边工具栏，同窗可折叠）
    // 第五批：底栏/侧栏拆成两条独立窄面板，只贴投屏窗口底边/
    // 右缘外（空间不够压内侧边缘条），绝不覆盖投屏窗口本体——
    // 旧版整窗覆盖面板吃掉画面点击与窗口拖动（跨窗口 hitTest
    // 不穿透），是「控制不了/拖不动」的根源。60Hz 轮询
    // CGWindowList 按 scrcpy pid 匹配窗口 frame 跟随贴合。
    // 拖底栏/侧栏空白处整窗移动（AX 改 scrcpy 窗口位置）；
    // 标题栏拖动走 scrcpy 原生。折叠状态全局记住。

    /// 同步控制条集合与投屏集合：新开的台出栏，关掉的台收栏。
    func syncMirrorBars() {
        // 原生窗口不要组件控制栏（老板定）；自建窗口控制栏在
        // 窗口内一体。贴边面板一律收起，不再弹出。
        for serial in Array(mirrorBarPanels.keys) {
            hideMirrorBar(serial: serial)
        }
        mirrorBarFollowTimer?.invalidate()
        mirrorBarFollowTimer = nil
    }

    func mirrorBarDeviceName(serial: String) -> String {
        deviceRows.first(where: { $0.matchesSerial(serial) })?.name
            ?? adbDevices.first(where: { $0.serial == serial })?.model
            ?? serial
    }

    /// 折叠/展开控制条（全局记住，下次投屏保持；带过渡动画）。
    func toggleMirrorBarCollapsed() {
        mirrorBarAnimateOnce = true
        withAnimation(.easeInOut(duration: 0.18)) {
            mirrorBarCollapsed.toggle()
        }
        UserDefaults.standard.set(mirrorBarCollapsed,
                                  forKey: "mirrorBarCollapsed")
        updateMirrorBars()
    }

    private func makeMirrorPanel<Content: View>(rootView: Content) -> NSPanel {
        let panel = NSPanel(
            contentRect: NSRect(x: 0, y: 0, width: 320, height: 40),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered, defer: false)
        // 同 MirrorWindow 根因：代码创建的窗口/面板必须关
        // isReleasedWhenClosed，否则 close()+ARC 释放=过释放崩
        panel.isReleasedWhenClosed = false
        panel.level = .floating
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.isMovable = false
        panel.becomesKeyOnlyIfNeeded = true
        panel.hidesOnDeactivate = false
        // 不跨桌面跟随：面板留在投屏窗口所在桌面，与窗口一体；
        // 全屏时作为辅助窗口贴在全屏画面上
        panel.collectionBehavior = [.fullScreenAuxiliary]
        panel.contentView = MirrorBarHostingView(rootView: rootView)
        return panel
    }

    private func showMirrorBar(serial: String) {
        guard mirrorBarPanels[serial] == nil else { return }
        mirrorBarPanels[serial] = MirrorBarPanels(
            bottom: makeMirrorPanel(
                rootView: MirrorBottomBarView(m: self, serial: serial)),
            side: makeMirrorPanel(
                rootView: MirrorSideBarView(m: self, serial: serial)))
    }

    private func hideMirrorBar(serial: String) {
        mirrorBarPanels[serial]?.bottom.orderOut(nil)
        mirrorBarPanels[serial]?.side.orderOut(nil)
        mirrorBarPanels.removeValue(forKey: serial)
        mirrorBarLayouts.removeValue(forKey: serial)
        mirrorDragStart.removeValue(forKey: serial)
    }

    /// 跟随一帧：按每台 scrcpy 窗口当前 frame 贴合底栏/侧栏。
    /// 面板只占窗口外（或边缘条），窗口本体不被覆盖。
    func updateMirrorBars() {
        guard !mirrorBarPanels.isEmpty else { return }
        let frames = scrcpyWindowFrames()
        let frontPid = NSWorkspace.shared.frontmostApplication?
            .processIdentifier
        let scrcpyPids = Set(scrcpyProcs.values.map { $0.processIdentifier })
        let inContext = frontPid == ProcessInfo.processInfo.processIdentifier
            || (frontPid.map { scrcpyPids.contains($0) } ?? false)
        let animate = mirrorBarAnimateOnce
        mirrorBarAnimateOnce = false
        for (serial, panels) in mirrorBarPanels {
            guard inContext, mirroringSerials.contains(serial),
                  let proc = scrcpyProcs[serial], proc.isRunning,
                  let win = frames[proc.processIdentifier],
                  let screen = NSScreen.screens.first(where: {
                      $0.frame.intersects(win)
                  }) ?? NSScreen.main else {
                if panels.bottom.isVisible { panels.bottom.orderOut(nil) }
                if panels.side.isVisible { panels.side.orderOut(nil) }
                continue
            }
            let layout = mirrorBarLayout(windowFrame: win,
                                         collapsed: mirrorBarCollapsed,
                                         screenFrame: screen.frame)
            if mirrorBarLayouts[serial] != layout {
                mirrorBarLayouts[serial] = layout
            }
            placeMirrorPanel(panels.bottom, frame: layout.bottomFrame,
                             animate: animate)
            if let sideFrame = layout.sideFrame {
                if animate && !panels.side.isVisible {
                    panels.side.alphaValue = 0
                    panels.side.setFrame(sideFrame, display: true,
                                         animate: false)
                    panels.side.orderFrontRegardless()
                    NSAnimationContext.runAnimationGroup { ctx in
                        ctx.duration = 0.18
                        panels.side.animator().alphaValue = 1
                    }
                } else {
                    panels.side.alphaValue = 1
                    placeMirrorPanel(panels.side, frame: sideFrame,
                                     animate: animate)
                }
            } else if panels.side.isVisible {
                if animate {
                    NSAnimationContext.runAnimationGroup({ ctx in
                        ctx.duration = 0.15
                        panels.side.animator().alphaValue = 0
                    }, completionHandler: {
                        panels.side.orderOut(nil)
                        panels.side.alphaValue = 1
                    })
                } else {
                    panels.side.orderOut(nil)
                }
            }
        }
    }

    private func placeMirrorPanel(_ panel: NSPanel, frame: CGRect,
                                  animate: Bool) {
        if !panel.isVisible {
            panel.setFrame(frame, display: true, animate: false)
            panel.orderFrontRegardless()
        } else if abs(panel.frame.minX - frame.minX) > 0.5
                    || abs(panel.frame.minY - frame.minY) > 0.5
                    || abs(panel.frame.width - frame.width) > 0.5
                    || abs(panel.frame.height - frame.height) > 0.5 {
            panel.setFrame(frame, display: true, animate: animate)
        }
    }

    /// 拖底栏/侧栏空白处整窗移动：AX 改 scrcpy 窗口位置，
    /// 控制条靠跟随轮询贴回。translation 为手势累计位移
    /// （SwiftUI 坐标，y 向下，与 AX 坐标一致）。
    func dragMirrorWindow(serial: String, translation: CGSize,
                          ended: Bool) {
        if ended {
            mirrorDragStart.removeValue(forKey: serial)
            mirrorDragWarned = false
            return
        }
        guard let proc = scrcpyProcs[serial], proc.isRunning else { return }
        guard AXIsProcessTrusted() else {
            if !mirrorDragWarned {
                mirrorDragWarned = true
                let opts = [kAXTrustedCheckOptionPrompt
                    .takeUnretainedValue() as String: true] as CFDictionary
                _ = AXIsProcessTrustedWithOptions(opts)
                toast("拖控制条移窗需要在「系统设置 > 隐私与安全性 > "
                      + "辅助功能」允许本 App；也可以直接拖投屏窗口标题栏。",
                      ok: false)
            }
            return
        }
        let appEl = AXUIElementCreateApplication(proc.processIdentifier)
        var ref: CFTypeRef?
        guard AXUIElementCopyAttributeValue(
            appEl, kAXWindowsAttribute as CFString, &ref) == .success,
              let windows = ref as? [AXUIElement],
              let win = windows.first else { return }
        if mirrorDragStart[serial] == nil {
            var posRef: CFTypeRef?
            guard AXUIElementCopyAttributeValue(
                win, kAXPositionAttribute as CFString,
                &posRef) == .success,
                  let posValue = posRef else { return }
            var start = CGPoint.zero
            // swiftlint:disable:next force_cast
            AXValueGetValue(posValue as! AXValue, .cgPoint, &start)
            mirrorDragStart[serial] = start
        }
        guard let start = mirrorDragStart[serial] else { return }
        var target = CGPoint(x: start.x + translation.width,
                             y: start.y + translation.height)
        if let value = AXValueCreate(.cgPoint, &target) {
            _ = AXUIElementSetAttributeValue(
                win, kAXPositionAttribute as CFString, value)
        }
        updateMirrorBars()
    }


    /// 全部 scrcpy 窗口 frame（Cocoa 坐标），按进程 pid 索引。
    /// 按 pid 匹配不靠标题（无屏幕录制权限时标题为空）；同进程
    /// 多个窗口取面积最大的（主画面窗）。
    private func scrcpyWindowFrames() -> [Int32: CGRect] {
        guard let list = CGWindowListCopyWindowInfo(
            [.optionOnScreenOnly, .excludeDesktopElements],
            kCGNullWindowID) as? [[String: Any]],
              let main = NSScreen.main else { return [:] }
        var result: [Int32: CGRect] = [:]
        for info in list {
            guard let pid = info[kCGWindowOwnerPID as String] as? Int32,
                  scrcpyProcs.values.contains(where: {
                      $0.processIdentifier == pid
                  }),
                  (info[kCGWindowLayer as String] as? Int ?? -1) == 0,
                  let bounds = info[kCGWindowBounds as String]
                      as? [String: Any],
                  let x = bounds["X"] as? CGFloat,
                  let y = bounds["Y"] as? CGFloat,
                  let w = bounds["Width"] as? CGFloat,
                  let h = bounds["Height"] as? CGFloat, w > 100, h > 100
            else { continue }
            // CGWindow 坐标原点在主屏左上，Cocoa 原点在主屏左下
            let frame = CGRect(x: x, y: main.frame.height - (y + h),
                               width: w, height: h)
            if let old = result[pid],
               old.width * old.height >= w * h { continue }
            result[pid] = frame
        }
        return result
    }

    /// 点哪台的底部栏，哪台就是当前设备，防多台误操作。
    func activateMirrorDevice(serial: String) {
        if deviceSerial != serial,
           let row = deviceRows.first(where: { $0.matchesSerial(serial) }) {
            selectDevice(row)
        }
    }

    /// 全屏切换（底部栏「全屏」）：优先辅助功能 AXFullScreen
    /// （实测可切 scrcpy 窗口全屏）；本 App 没被授予辅助功能时
    /// 发 F11 给 scrcpy 进程兜底，并弹系统授权引导、toast 说明
    /// 手动办法，不假装已全屏。
    func toggleMirrorFullscreen(serial: String) {
        activateMirrorDevice(serial: serial)
        guard let proc = scrcpyProcs[serial], proc.isRunning else {
            toast("投屏窗口不在了，先重新开始投屏。", ok: false)
            return
        }
        let pid = proc.processIdentifier
        if AXIsProcessTrusted() {
            let appEl = AXUIElementCreateApplication(pid)
            var ref: CFTypeRef?
            if AXUIElementCopyAttributeValue(
                appEl, kAXWindowsAttribute as CFString, &ref) == .success,
               let windows = ref as? [AXUIElement],
               let win = windows.first {
                var cur: CFTypeRef?
                _ = AXUIElementCopyAttributeValue(
                    win, "AXFullScreen" as CFString, &cur)
                let isFull = (cur as? NSNumber)?.boolValue ?? false
                let err = AXUIElementSetAttributeValue(
                    win, "AXFullScreen" as CFString,
                    isFull ? kCFBooleanFalse : kCFBooleanTrue)
                if err == .success {
                    log(isFull ? "投屏已退出全屏。" : "投屏已全屏。")
                    return
                }
            }
            toast("全屏没切成：点一下投屏窗口，按 Option+F 试试。", ok: false)
            return
        }
        // 未授权：F11 兜底（scrcpy 快捷键）+ 系统授权引导
        let src = CGEventSource(stateID: .hidSystemState)
        for down in [true, false] {
            CGEvent(keyboardEventSource: src, virtualKey: 103,
                    keyDown: down)?.postToPid(pid)
        }
        let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue()
                        as String: true] as CFDictionary
        _ = AXIsProcessTrustedWithOptions(opts)
        toast("全屏指令已发。没生效的话：点投屏窗口按 Option+F；"
              + "或在「系统设置 > 隐私与安全性 > 辅助功能」允许 "
              + "TwinLink 后再点全屏。", ok: false)
    }

    // MARK: 键盘快捷键（为主，控制条为辅）
    // ⌘1 返回 ⌘2 主页 ⌘3 多任务 ⌘↑/⌘↓ 音量 ⌘0 电源 ⌘V 粘贴二维码/链接
    // 作用于当前设备；投屏窗口聚焦时靠全局监听（需系统允许输入监控，
    // 没给权限时 App 内快捷键照常可用）。

    func installShortcutMonitor() {
        if keyMonitor == nil {
            keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) {
                [weak self] event in
                guard let self = self else { return event }
                let handled = MainActor.assumeIsolated {
                    self.handleShortcut(event)
                }
                return handled ? nil : event
            }
        }
        if globalKeyMonitor == nil {
            globalKeyMonitor = NSEvent.addGlobalMonitorForEvents(
                matching: .keyDown) { [weak self] event in
                guard let self = self else { return }
                Task { @MainActor in
                    // 全局只在投屏开着时接管，避免在别的 App 里误触
                    if !self.mirroringSerials.isEmpty {
                        _ = self.handleShortcut(event)
                    }
                }
            }
        }
    }

    func handleShortcut(_ event: NSEvent) -> Bool {
        let mods = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        guard mods == .command else { return false }
        // 正在输入文字时不拦截（⌘V 粘贴、⌘↑ 移光标等保持系统行为）
        if NSApp.keyWindow?.firstResponder is NSTextView { return false }
        let key = event.charactersIgnoringModifiers ?? ""
        switch key {
        case "1": keyevent(4, "返回", serial: deviceSerial)
        case "2": keyevent(3, "主页", serial: deviceSerial)
        case "3": keyevent(187, "多任务", serial: deviceSerial)
        case "0": keyevent(26, "电源", serial: deviceSerial)
        case "v", "V": pasteQRCode()
        default:
            if event.keyCode == 126 {  // ↑
                keyevent(24, "音量+", serial: deviceSerial)
            } else if event.keyCode == 125 {  // ↓
                keyevent(25, "音量-", serial: deviceSerial)
            } else {
                return false
            }
        }
        return true
    }

    // MARK: 粘贴二维码 / 链接
    // 路径：图片 → 存手机相册 DCIM/TwinLink 并刷媒体库 → 尝试调起微信扫一扫
    // （多数机型该 Activity 未导出，会失败）→ Vision 本地解码：链接直接在
    // 手机打开，文本复制回剪贴板并提示；解不出则打开相册图让用户手动识别。
    // 剪贴板是链接文本 → 直接手机打开。

    func pasteQRCode() {
        let pb = NSPasteboard.general
        if let img = NSImage(pasteboard: pb),
           let tiff = img.tiffRepresentation,
           let rep = NSBitmapImageRep(data: tiff),
           let png = rep.representation(using: .png, properties: [:]) {
            handleQRImage(pngData: png)
            return
        }
        if let text = pb.string(forType: .string),
           !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            sendBoxText(text)
            return
        }
        toast("剪贴板里没有可发的内容。先复制链接、文字或二维码图片，再按 ⌘V。", ok: false)
    }

    func handleDroppedQRImage(_ url: URL) {
        guard let img = NSImage(contentsOf: url),
              let tiff = img.tiffRepresentation,
              let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else {
            toast("这张图片读不出来，换一张试试。", ok: false)
            return
        }
        handleQRImage(pngData: png)
    }

    func handleQRImage(pngData: Data) {
        sendImageData(pngData, label: "二维码图片")
    }

    func openURLOnPhone(_ url: String,
                        done: (@MainActor (Bool) -> Void)? = nil) {
        guard let serial = deviceSerial else {
            toast("还没连上手机，链接没法打开。先去「连接」页连上投屏。", ok: false)
            done?(false)
            return
        }
        DispatchQueue.global().async {
            let escaped = escapeSingleQuotes(url)
            let (rc, out) = runCmd(ADB, ["-s", serial, "shell", "am", "start",
                                         "-a", "android.intent.action.VIEW",
                                         "-d", "'\(escaped)'"])
            let failed = rc != 0 || out.contains("Error") || out.contains("Exception")
            Task { @MainActor in
                self.toast(failed ? "链接在手机打开失败：\(humanErrorText(out, context: .link))"
                                  : "链接已在手机打开",
                           ok: !failed)
                done?(!failed)
            }
        }
    }

    // MARK: 新手引导

    func finishOnboarding() {
        showOnboarding = false
        UserDefaults.standard.set(true, forKey: "hasOnboarded")
    }
}

// MARK: - 投屏一体控制界面（底部导航三键 + 侧边工具栏，只图标）
// 第五批：底栏 ≡ ⌂ ↩ 手机导航样式只图标小尺寸；侧边只图标、
// 悬停 tooltip 出文字；展开/折叠图标按钮 + 过渡动画。底栏与
// 侧栏是两个独立窄面板（见 Model.syncMirrorBars），不覆盖
// 投屏窗口，点击/拖动直达 scrcpy。空白处可拖整窗。

/// 每台投屏的两条控制面板（底栏 + 侧栏）。
struct MirrorBarPanels {
    var bottom: NSPanel
    var side: NSPanel
}

/// 控制条 hosting view：首次点击直接生效（不先激活 App）。
final class MirrorBarHostingView<Content: View>: NSHostingView<Content> {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

/// 控制条磨玻璃底（圆角只在外侧，贴窗口一侧直角零间隙一体）。
struct MirrorBarBackground: View {
    var corners: RectangleCornerRadii
    var body: some View {
        let shape = UnevenRoundedRectangle(cornerRadii: corners,
                                           style: .continuous)
        ZStack {
            shape.fill(.ultraThinMaterial)
            shape.fill(LinearGradient(
                colors: [Color.white.opacity(0.55),
                         Color(red: 0.88, green: 0.93, blue: 0.99)
                             .opacity(0.45)],
                startPoint: .top, endPoint: .bottom))
            shape.stroke(Color.white.opacity(0.75), lineWidth: 1)
        }
    }
}

/// 底栏：折叠细栏（点展开）/ 展开 ≡ ⌂ ↩ + 右下角折叠图标。
struct MirrorBottomBarView: View {
    @ObservedObject var m: Model
    var serial: String
    var previewLayout: MirrorBarLayout? = nil
    @State var hovered: String? = nil

    var layout: MirrorBarLayout {
        previewLayout ?? m.mirrorBarLayouts[serial] ?? mirrorBarLayout(
            windowFrame: CGRect(x: 0, y: 34, width: 321, height: 560),
            collapsed: false,
            screenFrame: CGRect(x: 0, y: 0, width: 1440, height: 900))
    }

    var body: some View {
        let layout = self.layout
        ZStack {
            MirrorBarBackground(corners: RectangleCornerRadii(
                topLeading: 0, bottomLeading: 14,
                bottomTrailing: 14, topTrailing: 0))
                .gesture(dragGesture)
                .help("拖动移动投屏窗口")
            if layout.collapsed {
                collapsedStrip(layout: layout)
                    .transition(.opacity)
            } else {
                expandedNav(layout: layout)
                    .transition(.opacity)
            }
        }
        .frame(width: layout.bottomFrame.width,
               height: layout.bottomHeight)
        .animation(.easeInOut(duration: 0.18), value: layout.collapsed)
    }

    var dragGesture: some Gesture {
        DragGesture(minimumDistance: 4)
            .onChanged { value in
                m.dragMirrorWindow(serial: serial,
                                   translation: value.translation,
                                   ended: false)
            }
            .onEnded { _ in
                m.dragMirrorWindow(serial: serial, translation: .zero,
                                   ended: true)
            }
    }

    func collapsedStrip(layout: MirrorBarLayout) -> some View {
        Button(action: { m.toggleMirrorBarCollapsed() }) {
            HStack(spacing: 4) {
                AppIcon(name: "chevron-up", size: 9, color: subInk)
                Text(m.mirrorBarDeviceName(serial: serial))
                    .font(.system(size: 10, weight: .medium))
                    .lineLimit(1).truncationMode(.tail)
            }
            .foregroundColor(subInk)
            .padding(.horizontal, 8)
            .frame(width: layout.bottomFrame.width,
                   height: layout.bottomHeight)
            .contentShape(Rectangle())
        }
        .buttonStyle(PressableStyle())
        .accessibilityLabel("展开控制栏")
        .help("展开投屏控制（底部导航键 + 侧边栏）· 拖动可移窗")
    }

    func expandedNav(layout: MirrorBarLayout) -> some View {
        ZStack {
            // 三键居中于投屏窗口宽度内（不含侧栏角部）
            HStack(spacing: 6) {
                ForEach(mirrorNavKeys, id: \.label) { key in
                    navButton(key)
                }
            }
            .frame(width: layout.windowWidth, height: layout.bottomHeight)
            .frame(width: layout.bottomFrame.width,
                   height: layout.bottomHeight, alignment: .leading)
            // 右下角折叠：只图标
            Button(action: { m.toggleMirrorBarCollapsed() }) {
                AppIcon(name: "chevron-down", size: 10, color: subInk)
                    .frame(width: 30, height: layout.bottomHeight)
                    .background(hovered == "折叠"
                                ? accentBlue.opacity(0.14) : Color.clear,
                                in: RoundedRectangle(cornerRadius: 8,
                                                     style: .continuous))
                    .contentShape(Rectangle())
            }
            .buttonStyle(PressableStyle())
            .onHover { hovered = $0 ? "折叠" : nil }
            .accessibilityLabel("折叠控制栏")
            .help("收起投屏控制（只留底部细栏）")
            .frame(width: layout.bottomFrame.width,
                   height: layout.bottomHeight, alignment: .trailing)
            .padding(.trailing, 4)
        }
    }

    func navButton(_ key: MirrorNavKey) -> some View {
        Button(action: {
            m.activateMirrorDevice(serial: serial)
            m.keyevent(key.keyCode, key.label, serial: serial)
        }) {
            Text(key.glyph)
                // 三个字形视觉大小不一，逐个校准到等大
                .font(.system(size: key.glyph == "⌂" ? 20
                              : (key.glyph == "≡" ? 17 : 16),
                              weight: .medium))
                .foregroundColor(ink)
                .frame(width: 46, height: 26)
                .background(hovered == key.label
                            ? accentBlue.opacity(0.14) : Color.clear,
                            in: RoundedRectangle(cornerRadius: 8,
                                                 style: .continuous))
                .contentShape(Rectangle())
        }
        .buttonStyle(PressableStyle())
        .onHover { hovered = $0 ? key.label : nil }
        .accessibilityLabel(key.label)
        .help("\(key.label)（\(key.shortcut)）· \(m.mirrorBarDeviceName(serial: serial))")
    }
}

/// 侧栏：只图标竖排，悬停 tooltip 出文字说明。
struct MirrorSideBarView: View {
    @ObservedObject var m: Model
    var serial: String
    var previewLayout: MirrorBarLayout? = nil
    @State var hovered: String? = nil

    var layout: MirrorBarLayout {
        previewLayout ?? m.mirrorBarLayouts[serial] ?? mirrorBarLayout(
            windowFrame: CGRect(x: 0, y: 34, width: 321, height: 560),
            collapsed: false,
            screenFrame: CGRect(x: 0, y: 0, width: 1440, height: 900))
    }

    var sideHeight: CGFloat {
        layout.sideFrame?.height ?? layout.windowHeight
    }

    /// 矮窗口（横屏/全屏）时压扁按钮，9 个图标不溢出不裁切。
    var buttonHeight: CGFloat {
        min(32, max(22, (sideHeight - 12) / 9 - 2))
    }

    var isRecordingThis: Bool {
        m.recording && m.recordSerial == serial
    }

    var body: some View {
        let layout = self.layout
        ZStack {
            MirrorBarBackground(corners: RectangleCornerRadii(
                topLeading: 0, bottomLeading: 0,
                bottomTrailing: 0, topTrailing: 14))
                .gesture(dragGesture)
                .help("拖动移动投屏窗口")
            VStack(spacing: 2) {
                Spacer(minLength: 0)
                ForEach(Array(mirrorBarKeyActions.suffix(3)), id: \.label) {
                    action in
                    sideButton(label: action.label,
                               help: "\(action.label)（\(action.shortcut)）") {
                        m.keyevent(action.keyCode, action.label,
                                   serial: serial)
                    }
                }
                Divider().frame(width: 24).padding(.vertical, 3)
                sideButton(label: "截图", help: "截图存到 Mac 桌面") {
                    m.screenshot(serial: serial)
                }
                sideButton(label: isRecordingThis ? "停录屏" : "录屏",
                           help: isRecordingThis ? "停止录屏，文件存桌面"
                                                 : "录屏存到 Mac 桌面",
                           danger: isRecordingThis) {
                    m.toggleRecord(serial: serial)
                }
                Divider().frame(width: 24).padding(.vertical, 3)
                sideButton(label: "全屏",
                           help: "投屏窗口全屏/退出全屏") {
                    m.toggleMirrorFullscreen(serial: serial)
                }
                sideButton(label: "粘贴",
                           help: "把 Mac 剪贴板发到手机：链接打开、文字进剪贴板、图片进相册") {
                    m.pasteQRCode()
                }
                sideButton(label: "停投屏",
                           help: "只停这台的投屏，不影响其他台",
                           danger: true) {
                    m.stopMirror(serial: serial)
                }
            }
            .padding(.vertical, 6)
            .frame(width: layout.sideWidth, height: sideHeight)
        }
        .frame(width: layout.sideWidth, height: sideHeight)
    }

    var dragGesture: some Gesture {
        DragGesture(minimumDistance: 4)
            .onChanged { value in
                m.dragMirrorWindow(serial: serial,
                                   translation: value.translation,
                                   ended: false)
            }
            .onEnded { _ in
                m.dragMirrorWindow(serial: serial, translation: .zero,
                                   ended: true)
            }
    }

    func sideButton(label: String, help: String,
                    danger: Bool = false,
                    action: @escaping () -> Void) -> some View {
        Button(action: {
            m.activateMirrorDevice(serial: serial)
            action()
        }) {
            AppIcon(name: mirrorSideIcons[label] ?? "help",
                    size: buttonHeight >= 30 ? 14 : 12,
                    color: danger ? accentRed : ink)
                .frame(width: 34, height: buttonHeight)
                .background(hovered == label
                            ? accentBlue.opacity(0.14) : Color.clear,
                            in: RoundedRectangle(cornerRadius: 8,
                                                 style: .continuous))
                .contentShape(Rectangle())
        }
        .buttonStyle(PressableStyle())
        .onHover { hovered = $0 ? label : nil }
        .accessibilityLabel(label)
        .help("\(help) · \(m.mirrorBarDeviceName(serial: serial))")
    }
}

/// 预览拼图（离线截图验收用）：假投屏窗口 + 底栏/侧栏按真实
/// layout 拼合，证明控制条不盖窗口本体。
struct MirrorBarPreviewView: View {
    @ObservedObject var m: Model
    var serial: String
    var layout: MirrorBarLayout

    var canvas: CGRect {
        var rect = layout.windowFrame.union(layout.bottomFrame)
        if let side = layout.sideFrame { rect = rect.union(side) }
        return rect
    }

    var body: some View {
        let win = layout.windowFrame
        let canvas = self.canvas
        let origin = canvas.origin
        ZStack(alignment: .topLeading) {
            // 假投屏画面
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(LinearGradient(
                    colors: [Color(red: 0.16, green: 0.20, blue: 0.30),
                             Color(red: 0.30, green: 0.42, blue: 0.60)],
                    startPoint: .top, endPoint: .bottom))
                .overlay(
                    Text("投屏画面\n点击直达手机 · 标题栏可拖")
                        .font(.system(size: 13, weight: .medium))
                        .foregroundColor(.white.opacity(0.85))
                        .multilineTextAlignment(.center))
                .frame(width: win.width, height: win.height)
                .offset(x: win.minX - origin.x,
                        y: canvas.height
                            - (win.maxY - origin.y))
            if let side = layout.sideFrame {
                MirrorSideBarView(m: m, serial: serial,
                                  previewLayout: layout)
                    .offset(x: side.minX - origin.x,
                            y: canvas.height
                                - (side.maxY - origin.y))
            }
            MirrorBottomBarView(m: m, serial: serial,
                                previewLayout: layout)
                .offset(x: layout.bottomFrame.minX - origin.x,
                        y: canvas.height
                            - (layout.bottomFrame.maxY - origin.y))
        }
        .frame(width: layout.panelFrame.width,
               height: canvas.height,
               alignment: .topLeading)
    }
}
