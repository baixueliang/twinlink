import SwiftUI
import AppKit
import Security

struct PhoneApp: Identifiable, Hashable {
    var id: String { pkg }
    var pkg: String
    var name: String
}

struct PhoneFile: Identifiable, Hashable {
    var id: String { name }
    var name: String
    var isDir: Bool
    var date: Date?
    var size: Int64
}

let knownAppNames: [String: String] = [
    "com.ss.android.article.news": "今日头条",
    "com.tencent.mm": "微信",
    "com.tencent.mobileqq": "QQ",
    "com.xingin.xhs": "小红书",
    "com.ss.android.ugc.aweme": "抖音",
    "com.smile.gifmaker": "快手",
    "tv.danmaku.bili": "哔哩哔哩",
    "com.taobao.taobao": "淘宝",
    "com.jingdong.app.mall": "京东",
    "com.eg.android.AlipayGphone": "支付宝",
    "com.autonavi.minimap": "高德地图",
    "com.baidu.BaiduMap": "百度地图",
    "com.tencent.qqlive": "腾讯视频",
    "com.youku.phone": "优酷",
    "com.qiyi.video": "爱奇艺",
    "com.netease.cloudmusic": "网易云音乐",
    "com.tencent.qqmusic": "QQ音乐",
    "com.android.chrome": "Chrome",
    "com.UCMobile": "UC浏览器",
    "com.vivo.browser": "vivo浏览器",
    "com.android.camera": "相机",
    "com.vivo.gallery": "相册",
    "com.android.settings": "设置",
    "com.tencent.wework": "企业微信",
    "com.alibaba.android.rimet": "钉钉",
    "com.ss.android.lark": "飞书",
    "com.sankuai.meituan": "美团",
    "me.ele": "饿了么",
    "ctrip.android.view": "携程",
    "com.MobileTicket": "铁路12306",
    "com.icbc": "工商银行",
    "com.chinamworld.main": "建设银行",
    "com.android.bankabc": "农业银行",
    "com.tencent.androidqqmail": "QQ邮箱",
    "com.netease.mail": "网易邮箱大师",
    "com.douban.frodo": "豆瓣",
    "com.zhihu.android": "知乎",
    "com.sina.weibo": "微博",
    "com.ss.android.article.video": "西瓜视频",
    "com.kuaishou.nebula": "快手极速版",
    "com.ss.android.ugc.aweme.lite": "抖音极速版",
]

extension Model {
    // MARK: 传输完整性（第五批：1661.jpg 0 字节空文件）
    // 以下助手都在后台线程调用（同步跑 adb）。规矩：传完核大小，
    // 不完整自动重试一次，再不过删掉落下的空/残文件并返回失败，
    // 调用方如实提示用户重试，绝不把 0 字节当成功。

    /// 手机端文件大小（stat -c %s），查不到返回 nil。
    nonisolated func remoteFileSize(serial: String, path: String) -> Int64? {
        let (_, out) = runCmd(ADB, ["-s", serial, "shell",
                                    "stat", "-c", "%s",
                                    shellQuoted(path)])
        return parseRemoteFileSize(out)
    }

    /// 本地文件大小，查不到返回 nil。
    nonisolated func localFileSize(path: String) -> Int64? {
        let attrs = try? FileManager.default
            .attributesOfItem(atPath: path)
        return (attrs?[.size] as? NSNumber)?.int64Value
    }

    /// adb push 并核手机端大小；失败/不完整重试一次；
    /// 最终失败删掉手机端残文件（不留 0 字节）。源文件为空
    /// 直接失败不传。
    nonisolated func pushVerified(serial: String, localPath: String,
                      remotePath: String) -> Bool {
        guard let expected = localFileSize(path: localPath),
              expected > 0 else { return false }
        for attempt in 1...transferMaxAttempts {
            let (rc, _) = runCmd(ADB, ["-s", serial, "push",
                                       localPath, remotePath])
            if rc == 0, transferSizeMatches(
                expected: expected,
                actual: remoteFileSize(serial: serial, path: remotePath)) {
                return true
            }
            if !shouldRetryTransfer(afterAttempt: attempt) {
                _ = runCmd(ADB, ["-s", serial, "shell", "rm", "-f",
                                 shellQuoted(remotePath)])
            }
        }
        return false
    }

    /// adb pull 并核本地大小（与手机端大小相等且 >0）；失败/
    /// 不完整重试一次；最终失败删掉本地残文件（不留 0 字节，
    /// 尤其相册缩略图缓存，0 字节会永久挡住重拉）。
    nonisolated func pullVerified(serial: String, remotePath: String,
                      localPath: String) -> Bool {
        guard let expected = remoteFileSize(serial: serial,
                                            path: remotePath),
              expected > 0 else {
            try? FileManager.default.removeItem(atPath: localPath)
            return false
        }
        for attempt in 1...transferMaxAttempts {
            try? FileManager.default.removeItem(atPath: localPath)
            let (rc, _) = runCmd(ADB, ["-s", serial, "pull",
                                       remotePath, localPath])
            if rc == 0, transferSizeMatches(
                expected: expected,
                actual: localFileSize(path: localPath)) {
                return true
            }
            if !shouldRetryTransfer(afterAttempt: attempt) {
                try? FileManager.default.removeItem(atPath: localPath)
            }
        }
        return false
    }
}

extension Model {
    // MARK: 投屏参数 / 录屏

    func mirrorArgs(serial: String, recordPath: String?,
                    qualityOverride: String? = nil) -> [String] {
        // scrcpy 剪贴板自动同步是双向的、拆不开方向：任一方向关就关掉它，
        // 允许的方向改走伴侣通道（/v1/clipboard）单独控制。
        let bothWays = settings.clipboardDesktopToPhone && settings.clipboardPhoneToDesktop
        let model = adbDevices.first(where: { $0.serial == serial })?.model ?? deviceModel
        return twinLinkMirrorArgs(serial: serial,
                           quality: qualityOverride ?? quality,
                           stayAwake: stayAwake,
                           screenOff: screenOff, clipboardSync: bothWays,
                           recordPath: recordPath,
                           windowTitle: mirrorWindowTitle(model: model, serial: serial))
    }

    /// 当前设备投屏状态同步到旧字段（mirroring/scrcpyProc 供现有界面用），
    /// 并同步每台投屏的窗口底部控制栏（开一台出一台的栏，关哪台收哪台）。
    func syncMirrorState() {
        if let serial = deviceSerial, nativeMirrorSessions[serial] != nil {
            mirroring = true
            scrcpyProc = nil
        } else if let serial = deviceSerial, let proc = scrcpyProcs[serial], proc.isRunning {
            mirroring = true
            scrcpyProc = proc
        } else {
            mirroring = false
            scrcpyProc = nil
        }
        syncMirrorBars()
    }

    func launchScrcpy(recordPath: String?) {
        guard let serial = deviceSerial else { toast("还没连上手机，先选一种连接方式连上。", ok: false); return }
        launchScrcpy(serial: serial, recordPath: recordPath)
    }

    /// 多设备：每台一个 scrcpy 进程/窗口（-s serial 区分），互不影响。
    /// 上限 4 台；多开新窗口自动降档（已开的窗口不重启、不受影响）。
    func launchScrcpy(serial: String, recordPath: String?) {
        let already = nativeMirrorSessions[serial] != nil
            || (scrcpyProcs[serial]?.isRunning ?? false)
        guard canStartMirror(mirroringCount: mirroringSerials.count,
                             alreadyMirroring: already) else {
            toast("投屏已开满 \(MAX_MIRROR_COUNT) 台。下一步：先关掉一台投屏，再开这台。",
                  ok: false)
            return
        }
        let totalAfter = already ? mirroringSerials.count
            : mirroringSerials.count + 1
        let effective = effectiveMirrorQuality(base: quality,
                                               totalCount: totalAfter)
        // 用户自己选：自建窗口（带一体组件/控制栏）或原生窗口
        // （scrcpy 原生窗口，不带组件控制栏）。选哪种就用哪种，
        // 自建失败不自动切原生，尊重选择、报错重试。
        if mirrorNativeWindow {
            launchNativeMirror(serial: serial, quality: effective,
                               recordWhenReady: recordPath != nil)
            if effective != quality {
                log("多开自动降档：本台\(effective)画质，共 \(totalAfter) 台")
            }
            return
        }
        if let old = nativeMirrorSessions[serial] {
            old.onEnd = nil
            nativeMirrorSessions.removeValue(forKey: serial)
            old.stop()
        }
        scrcpyProcs[serial]?.terminate()
        let p = Process()
        p.executableURL = URL(fileURLWithPath: SCRCPY)
        p.arguments = mirrorArgs(serial: serial, recordPath: recordPath,
                                 qualityOverride: effective)
        var env = ProcessInfo.processInfo.environment
        env["PATH"] = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
        env["ADB"] = ADB
        if let srv = SCRCPY_SERVER { env["SCRCPY_SERVER_PATH"] = srv }
        p.environment = env
        do {
            try p.run()
            scrcpyProcs[serial] = p
            mirroringSerials.insert(serial)
            if let recordPath = recordPath {
                self.recordPath = recordPath
                recordSerial = serial
                recording = true
                toast("录屏已开始，文件将存到桌面")
                log("录屏已开始，文件将存到：\(recordPath)")
            } else if effective != quality {
                toast("投屏已启动（原生窗口 · 多开自动降档：本台\(effective)画质，共 \(totalAfter) 台）")
            } else {
                toast("投屏已启动（原生窗口 · \(quality)画质）")
            }
            syncMirrorState()
        } catch {
            toast("投屏启动失败：\(humanErrorText(error.localizedDescription, context: .mirror))", ok: false)
        }
    }

    func stopMirror(serial: String) {
        if let session = nativeMirrorSessions[serial] {
            session.stop()
            return
        }
        if recordSerial == serial {
            toggleRecord(serial: serial, resumeMirror: false); return
        }
        scrcpyProcs[serial]?.terminate()
        scrcpyProcs.removeValue(forKey: serial)
        mirroringSerials.remove(serial)
        toast("投屏已停止")
        syncMirrorState()
    }

    /// 自建投屏大窗口：一体窗口带组件/控制栏；失败报错重试，不自动切原生。
    func launchNativeMirror(serial: String, quality effective: String,
                            recordWhenReady: Bool = false) {
        if let old = nativeMirrorSessions[serial] {
            old.onEnd = nil
            nativeMirrorSessions.removeValue(forKey: serial)
            old.stop()
        }
        scrcpyProcs[serial]?.terminate()
        scrcpyProcs.removeValue(forKey: serial)
        let model = adbDevices.first(where: { $0.serial == serial })?.model
            ?? deviceModel
        let session = MirrorNativeSession(serial: serial, modelName: model,
                                          quality: effective)
        session.onAction = { [weak self] action in
            guard let self else { return }
            switch action {
            case "record-started":
                self.recording = true
                self.recordSerial = serial
                self.toast("录屏已开始（自建窗口内录，不切窗口），再点录屏停止")
                self.log("自建窗口录屏已开始")
            case let a where a.hasPrefix("record-done:"):
                self.recording = false
                self.recordSerial = nil
                let path = String(a.dropFirst("record-done:".count))
                self.toast("录屏已存到桌面：\((path as NSString).lastPathComponent)")
                self.log("录屏已停止，文件在：\(path)")
                NSWorkspace.shared.activateFileViewerSelecting(
                    [URL(fileURLWithPath: path)])
            case let a where a.hasPrefix("record-failed:"):
                self.recording = false
                self.recordSerial = nil
                self.toast("录屏失败：\(a.dropFirst("record-failed:".count))",
                           ok: false)
            case let a where a.hasPrefix("screenshot-done:"):
                self.toast("截图已存到桌面：\(a.dropFirst("screenshot-done:".count))")
            case let a where a.hasPrefix("screenshot-failed:"):
                self.toast("截图失败：\(a.dropFirst("screenshot-failed:".count))",
                           ok: false)
            case "paste": self.pasteQRCode()
            default: break
            }
        }
        session.onEnd = { [weak self] ended, error in
            guard let self else { return }
            if self.nativeMirrorSessions[serial] === ended {
                self.nativeMirrorSessions.removeValue(forKey: serial)
                self.mirroringSerials.remove(serial)
            }
            self.syncMirrorState()
            if let error {
                self.recording = false
                self.recordSerial = nil
                if ended.framesRendered > 0 {
                    self.toast("投屏连接断了（\(error)）。下一步：确认手机亮屏同 Wi-Fi，再点开始投屏。",
                               ok: false)
                    self.log("自建投屏中途断开：\(error)（已出画 \(ended.framesRendered) 帧）")
                } else {
                    self.toast("自建投屏窗口没起来（\(error)）。下一步：确认手机亮屏同 Wi-Fi，再点开始投屏。",
                               ok: false)
                    self.log("自建投屏失败：\(error)")
                }
            } else {
                self.toast("投屏已停止")
            }
        }
        session.recordWhenReady = recordWhenReady
        nativeMirrorSessions[serial] = session
        mirroringSerials.insert(serial)
        session.show()
        toast("投屏已启动（自建窗口 · \(effective)画质）")
        syncMirrorState()
    }

    /// 录屏开关。serial 不传用当前设备（投屏页/设置页）；
    /// 底部栏传自己那台，录哪台停哪台。已有别台在录时不抢。
    /// resumeMirror：经典录屏停录会杀掉 scrcpy 进程，默认停录后
    /// 自动把投屏拉回来（用户点的是停录屏、不是停投屏）；
    /// stopMirror 走这里时传 false，别把刚停的投屏又拉起来。
    func toggleRecord(serial explicitSerial: String? = nil,
                      resumeMirror: Bool = true) {
        // 自建窗口录屏走窗口内录；原生窗口走 scrcpy --record。
        if let serial = explicitSerial ?? deviceSerial,
           let session = nativeMirrorSessions[serial] {
            if recording, let recordSerial, recordSerial != serial {
                toast("正在录另一台，先停掉那台的录屏。", ok: false)
                return
            }
            session.toggleNativeRecord()
            return
        }
        if recording {
            if let explicitSerial = explicitSerial,
               recordSerial != explicitSerial {
                toast("正在录另一台，先停掉那台的录屏。", ok: false)
                return
            }
            // SIGINT 让 scrcpy 正常收尾 MP4
            if let serial = recordSerial {
                scrcpyProcs[serial]?.interrupt()
                scrcpyProcs.removeValue(forKey: serial)
                mirroringSerials.remove(serial)
            }
            let path = recordPath
            let stoppedSerial = recordSerial
            recording = false
            recordSerial = nil
            toast(resumeMirror && stoppedSerial != nil
                  ? "录屏已停止，文件在桌面，投屏马上恢复"
                  : "录屏已停止，文件在桌面")
            notifyIfBackground(title: "录屏已完成", body: "视频已存到 Mac 桌面。")
            log("录屏已停止，文件在：\(path)")
            NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
            syncMirrorState()
            if resumeMirror, let stoppedSerial {
                // 等旧 scrcpy 收尾退出再拉新投屏，避免同 serial 抢服务
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) {
                    [weak self] in
                    guard let self, !self.recording,
                          self.nativeMirrorSessions[stoppedSerial] == nil,
                          !(self.scrcpyProcs[stoppedSerial]?.isRunning
                            ?? false) else { return }
                    self.launchScrcpy(serial: stoppedSerial,
                                      recordPath: nil)
                }
            }
        } else {
            guard let serial = explicitSerial ?? deviceSerial else {
                toast("还没连上手机，没法录屏。", ok: false); return
            }
            let name = recordFileName(date: Date())
            let path = FileManager.default.homeDirectoryForCurrentUser
                .appendingPathComponent("Desktop/\(name)").path
            launchScrcpy(serial: serial, recordPath: path)
        }
    }

    func applyMirrorSettings() {
        UserDefaults.standard.set(quality, forKey: "quality")
        UserDefaults.standard.set(screenOff, forKey: "screenOff")
        UserDefaults.standard.set(stayAwake, forKey: "stayAwake")
        clipboardSync = settings.clipboardDesktopToPhone && settings.clipboardPhoneToDesktop
        UserDefaults.standard.set(clipboardSync, forKey: "clipboardSync")
        if mirroring && !recording, let serial = deviceSerial {
            // 设置连发防抖：同步设置短时间内多次到达时只重启
            // 一次投屏，避免窗口反复重建（2027-01-01 真机 1 秒
            // 内重启 3 次）。
            if let last = lastMirrorSettingsRestartAt,
               Date().timeIntervalSince(last) < 3 { return }
            lastMirrorSettingsRestartAt = Date()
            log("投屏设置已更新，正在按新设置重启投屏窗口…")
            launchScrcpy(serial: serial, recordPath: nil)
        }
    }

    // MARK: 快捷控制栏

    func keyevent(_ code: Int, _ label: String, serial explicitSerial: String? = nil) {
        guard let serial = explicitSerial ?? deviceSerial else { toast("还没连上手机。", ok: false); return }
        DispatchQueue.global().async {
            _ = runCmd(ADB, ["-s", serial, "shell", "input", "keyevent", "\(code)"])
            Task { @MainActor in self.log("已按：\(label)") }
        }
    }


    // MARK: 应用列表

    func loadApps() {
        guard let serial = deviceSerial else { apps = []; return }
        if appsLoading { return }
        appsLoading = true
        DispatchQueue.global().async {
            var pkgs: [String] = []
            let (_, out3) = runCmd(ADB, ["-s", serial, "shell", "pm", "list", "packages", "-3"])
            for line in out3.split(separator: "\n") {
                let s = String(line).trimmingCharacters(in: .whitespaces)
                if s.hasPrefix("package:") { pkgs.append(String(s.dropFirst(8))) }
            }
            // 常用系统应用（装了才显示）
            let (_, outAll) = runCmd(ADB, ["-s", serial, "shell", "pm", "list", "packages"])
            var all = Set<String>()
            for line in outAll.split(separator: "\n") {
                let s = String(line).trimmingCharacters(in: .whitespaces)
                if s.hasPrefix("package:") { all.insert(String(s.dropFirst(8))) }
            }
            for pkg in knownAppNames.keys where all.contains(pkg) && !pkgs.contains(pkg) {
                pkgs.append(pkg)
            }
            let list = pkgs.map { pkg -> PhoneApp in
                PhoneApp(pkg: pkg, name: displayName(forPackage: pkg, knownNames: knownAppNames))
            }.sorted { $0.name < $1.name }
            Task { @MainActor in
                self.apps = list
                self.appsLoading = false
                self.log("应用列表已加载：\(list.count) 个应用。")
            }
        }
    }

    func launchApp(_ app: PhoneApp) {
        guard let serial = deviceSerial else { log("还没连上手机。"); return }
        DispatchQueue.global().async {
            let (rc, out) = runCmd(ADB, ["-s", serial, "shell", "monkey", "-p", app.pkg,
                                         "-c", "android.intent.category.LAUNCHER", "1"])
            Task { @MainActor in
                if rc == 0 && !out.contains("No activities") {
                    self.toast("已在手机打开：\(app.name)")
                } else {
                    self.toast("打开 \(app.name) 失败。确认手机在线、应用没被禁用后重试。",
                               ok: false)
                    self.log("打开 \(app.name) 失败：\(humanErrorText(out, context: .link))")
                }
            }
        }
    }

    // MARK: 文件管理增强 / 相册

    func refreshFileEntries() {
        guard let serial = deviceSerial else { fileEntries = []; return }
        let dir = phoneDir
        DispatchQueue.global().async {
            let (_, out) = runCmd(ADB, ["-s", serial, "shell", statScript(dir: dir)])
            var entries: [PhoneFile] = parseStatOutput(out).map { entry in
                PhoneFile(
                    name: (entry.path as NSString).lastPathComponent,
                    isDir: entry.kind.contains("directory"),
                    date: entry.mtime.map { Date(timeIntervalSince1970: $0) },
                    size: entry.size)
            }
            if entries.isEmpty {
                // stat 不可用时兜底 ls
                let (_, lout) = runCmd(ADB, ["-s", serial, "shell", "ls", "-1", dir])
                entries = lout.split(separator: "\n").map {
                    PhoneFile(name: String($0), isDir: false, date: nil, size: 0)
                }.filter { !$0.name.isEmpty && !$0.name.contains("No such") }
            }
            entries.sort {
                if $0.isDir != $1.isDir { return $0.isDir }
                return ($0.date ?? .distantPast) > ($1.date ?? .distantPast)
            }
            let result = entries
            Task { @MainActor in
                self.fileEntries = result
                self.phoneFiles = result.map { $0.name }
                self.selectedFiles = self.selectedFiles.intersection(Set(result.map { $0.name }))
            }
        }
    }

    func pullSelected() {
        let names = Array(selectedFiles)
        guard !names.isEmpty else { log("先勾选要取的文件。"); return }
        guard let serial = deviceSerial else { return }
        let dest = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Downloads").path
        let dir = phoneDir
        busy = true
        DispatchQueue.global().async {
            var ok = 0
            var failed: [String] = []
            for name in names {
                if self.pullVerified(serial: serial,
                                     remotePath: "\(dir)/\(name)",
                                     localPath: dest + "/" + name) {
                    ok += 1
                } else {
                    failed.append(name)
                }
            }
            Task { @MainActor in
                self.busy = false
                if failed.isEmpty {
                    self.toast("已取 \(ok)/\(names.count) 个文件到 Mac 下载文件夹")
                } else {
                    self.toast("已取 \(ok)/\(names.count) 个；\(failed.joined(separator: "、")) 没取完整（已自动重试一次，空文件已删）。下一步：确认手机在线后重新取这几个。",
                               ok: false)
                }
            }
        }
    }

    func deleteSelected() {
        let names = Array(selectedFiles)
        guard let serial = deviceSerial, !names.isEmpty else { return }
        let dir = phoneDir
        busy = true
        DispatchQueue.global().async {
            var ok = 0
            for name in names {
                let escaped = escapeSingleQuotes(name)
                let (code, _) = runCmd(ADB, ["-s", serial, "shell", "rm", "-rf", "'\(dir)/\(escaped)'"])
                if code == 0 { ok += 1 }
            }
            Task { @MainActor in
                self.busy = false
                self.selectedFiles = []
                self.toast("已删除手机上 \(ok)/\(names.count) 项", ok: ok > 0)
                self.refreshFileEntries()
            }
        }
    }

    func renameFile(_ old: String, to new: String) {
        guard let serial = deviceSerial else { return }
        let dir = phoneDir
        let clean = new.trimmingCharacters(in: .whitespaces)
        guard !clean.isEmpty, !clean.contains("/") else { log("新名字不合法。"); return }
        DispatchQueue.global().async {
            let o = escapeSingleQuotes(old)
            let n = escapeSingleQuotes(clean)
            let (code, out) = runCmd(ADB, ["-s", serial, "shell", "mv", "'\(dir)/\(o)'", "'\(dir)/\(n)'"])
            Task { @MainActor in
                self.log(code == 0 ? "已重命名：\(old) → \(clean)"
                                   : "重命名失败：\(humanErrorText(out, context: .file))")
                self.refreshFileEntries()
            }
        }
    }

    func makeFolder(_ name: String) {
        guard let serial = deviceSerial else { return }
        let dir = phoneDir
        let clean = name.trimmingCharacters(in: .whitespaces)
        guard !clean.isEmpty, !clean.contains("/") else { log("文件夹名不合法。"); return }
        DispatchQueue.global().async {
            let n = escapeSingleQuotes(clean)
            let (code, out) = runCmd(ADB, ["-s", serial, "shell", "mkdir", "-p", "'\(dir)/\(n)'"])
            Task { @MainActor in
                self.log(code == 0 ? "已新建文件夹：\(clean)"
                                   : "建文件夹失败：\(humanErrorText(out, context: .file))")
                self.refreshFileEntries()
            }
        }
    }

    func loadAlbum() {
        guard let serial = deviceSerial else { albumEntries = []; return }
        if albumLoading { return }
        albumLoading = true
        DispatchQueue.global().async {
            var entries: [PhoneFile] = []
            for dir in ["/sdcard/DCIM/Camera", "/sdcard/Pictures/Screenshots"] {
                let (_, out) = runCmd(ADB, ["-s", serial, "shell", statScript(dir: dir)])
                for entry in parseStatOutput(out) where !entry.kind.contains("directory") {
                    let name = (entry.path as NSString).lastPathComponent
                    guard isAlbumMediaFile(name: name) else { continue }
                    entries.append(PhoneFile(
                        name: entry.path, isDir: false,
                        date: entry.mtime.map { Date(timeIntervalSince1970: $0) },
                        size: entry.size))
                }
            }
            entries.sort { ($0.date ?? .distantPast) > ($1.date ?? .distantPast) }
            let result = Array(entries.prefix(300))
            Task { @MainActor in
                self.albumEntries = result
                self.albumLoading = false
                self.log("相册已加载：\(result.count) 张照片/视频。")
                self.loadThumbs()
            }
        }
    }

    func loadThumbs() {
        guard let serial = deviceSerial else { return }
        let cache = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Caches/PhoneLink/thumbs")
        try? FileManager.default.createDirectory(at: cache, withIntermediateDirectories: true)
        let targets = albumEntries.prefix(48).filter {
            let ext = ($0.name as NSString).pathExtension.lowercased()
            return ["jpg", "jpeg", "png", "webp"].contains(ext) && $0.size < 20_000_000
                && thumbs[$0.name] == nil
        }
        DispatchQueue.global().async {
            for item in targets {
                let key = item.name.replacingOccurrences(of: "/", with: "_")
                let local = cache.appendingPathComponent(key)
                // 缓存里 0 字节/残文件（1661.jpg 坑）必须删掉重拉，
                // 否则 exists 判断会永久挡住、缩略图永远是空的
                let cachedSize = self.localFileSize(path: local.path)
                if !transferSizeMatches(expected: item.size,
                                        actual: cachedSize) {
                    _ = self.pullVerified(serial: serial,
                                          remotePath: item.name,
                                          localPath: local.path)
                }
                if let img = NSImage(contentsOf: local) {
                    let thumb = NSImage(size: NSSize(width: 120, height: 120))
                    thumb.lockFocus()
                    img.draw(in: NSRect(x: 0, y: 0, width: 120, height: 120),
                             from: .zero, operation: .copy, fraction: 1)
                    thumb.unlockFocus()
                    Task { @MainActor in self.thumbs[item.name] = thumb }
                }
            }
        }
    }

    func exportSelectedAlbum() {
        let paths = Array(selectedAlbum)
        guard !paths.isEmpty else { log("先勾选要导出的照片/视频。"); return }
        guard let serial = deviceSerial else { return }
        let fmt = DateFormatter(); fmt.dateFormat = "yyyyMMdd-HHmm"
        let destDir = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Downloads/手机相册-\(fmt.string(from: Date()))")
        try? FileManager.default.createDirectory(at: destDir, withIntermediateDirectories: true)
        busy = true
        DispatchQueue.global().async {
            var ok = 0
            var failed: [String] = []
            for path in paths {
                let name = (path as NSString).lastPathComponent
                if self.pullVerified(
                    serial: serial, remotePath: path,
                    localPath: destDir.appendingPathComponent(name).path) {
                    ok += 1
                } else {
                    failed.append(name)
                }
            }
            Task { @MainActor in
                self.busy = false
                if failed.isEmpty {
                    self.toast("相册导出完成：\(ok)/\(paths.count) 个到下载文件夹")
                } else {
                    self.toast("相册导出 \(ok)/\(paths.count) 个；\(failed.joined(separator: "、")) 没导完整（已自动重试一次，空文件已删）。下一步：确认手机在线后重新导出这几个。",
                               ok: false)
                }
                self.log("相册导出到：\(destDir.path)")
                NSWorkspace.shared.activateFileViewerSelecting([destDir])
            }
        }
    }

    // MARK: 拖 APK 安装 / 发文字链接 / 找手机

    func handleDropped(_ urls: [URL]) {
        let apks = urls.filter { $0.pathExtension.lowercased() == "apk" }
        let others = urls.filter { $0.pathExtension.lowercased() != "apk" }
        if !others.isEmpty { sendFilesUnified(others) }
        guard !apks.isEmpty else { return }
        guard let serial = deviceSerial else { log("还没连上手机，APK 没法安装。"); return }
        busy = true
        DispatchQueue.global().async {
            for apk in apks {
                Task { @MainActor in self.log("正在安装 \(apk.lastPathComponent) …") }
                let (code, out) = runCmd(ADB, ["-s", serial, "install", "-r", apk.path])
                Task { @MainActor in
                    if code == 0 && out.contains("Success") {
                        self.toast("安装成功：\(apk.lastPathComponent)")
                    } else {
                        self.toast("安装失败 \(apk.lastPathComponent)：\(humanErrorText(out, context: .install))", ok: false)
                    }
                }
            }
            Task { @MainActor in self.busy = false; self.loadApps() }
        }
    }

    func sendToPhone() {
        sendBoxText(sendText)
    }

    /// 找手机响铃。优先走伴侣协议 POST /v1/ring：手机端用闹钟通道真播放
    /// 铃声（静音/震动模式也出声）+ 震动 + 通知停止按钮。
    /// 旧实现只有 adb 震动 + 打开铃声目录（没有任何播放器出声），所以没声。
    /// 未配对同步/协议不通时才退回 adb 震动兜底，并如实提示可能只有震动。
    func toggleRing() {
        if ringing {
            ringing = false
            if let phone = currentPaired {
                httpRequest(method: "POST", host: phone.phoneHost, port: phone.phonePort,
                            path: "/v1/ring", token: phone.token,
                            body: Data(#"{"action":"stop"}"#.utf8), timeout: 5) { _, _, _ in }
            }
            if let serial = deviceSerial {
                DispatchQueue.global().async {
                    _ = runCmd(ADB, ["-s", serial, "shell", "cmd", "vibrator", "cancel"])
                }
            }
            log("找手机响铃已停止。")
            return
        }
        if let phone = currentPaired {
            ringing = true
            log("正在让手机响铃（闹钟铃声，静音也出声）…")
            httpRequest(method: "POST", host: phone.phoneHost, port: phone.phonePort,
                        path: "/v1/ring", token: phone.token,
                        body: Data(#"{"action":"start","seconds":30}"#.utf8),
                        timeout: 5) { [weak self] status, _, err in
                guard let self else { return }
                if status == 200 {
                    self.log("手机正在响铃震动，点「停止」结束（30 秒自动停）。")
                    Task { @MainActor in
                        try? await Task.sleep(nanoseconds: 31_000_000_000)
                        self.ringing = false
                    }
                } else {
                    self.ringing = false
                    self.log("响铃没发出去（HTTP \(status)\(err.map { "，\($0)" } ?? "")）。下一步：确认手机已扫码配对同步、与电脑同一 Wi-Fi、手机 App 在运行；或先连投屏用震动兜底。")
                    self.ringViaAdbFallback()
                }
            }
            return
        }
        ringViaAdbFallback()
    }

    /// adb 震动兜底（未配对同步时）：只有震动+调音量，adb 无法让手机真正
    /// 播放铃声；文案如实说明，并引导扫码配对后用真响铃。
    private func ringViaAdbFallback() {
        guard let serial = deviceSerial else {
            log("还没连上手机。下一步：先连接投屏，或扫码配对同步后点找手机真响铃。")
            return
        }
        ringing = true
        log("未配对同步，只能震动找手机（没有铃声）。扫码配对同步后点找手机可真响铃，静音也出声。")
        Task.detached {
            for _ in 0..<30 {
                let still = await MainActor.run { self.ringing }
                if !still { break }
                _ = runCmd(ADB, ["-s", serial, "shell", "cmd", "vibrator", "vibrate", "800"])
                _ = runCmd(ADB, ["-s", serial, "shell",
                                 "cmd media_session dispatch volume up; toybox sleep 1"])
                try? await Task.sleep(nanoseconds: 1_200_000_000)
            }
            Task { @MainActor in self.ringing = false }
        }
    }

    // MARK: 自动重连

    func rememberDevice() {
        guard let serial = deviceSerial else { return }
        // IP:端口 serial 才覆盖 lastSerial：mDNS 名覆盖掉 IP 后，
        // adb server 的 mDNS 缓存一空就无地址可试（2026-12-31 真机）。
        if serial.contains(":") && !serial.contains("_tcp") {
            UserDefaults.standard.set(serial, forKey: "lastSerial")
        } else if (UserDefaults.standard.string(forKey: "lastSerial")
                    ?? "").isEmpty {
            UserDefaults.standard.set(serial, forKey: "lastSerial")
        }
        UserDefaults.standard.set(deviceModel, forKey: "lastModel")
    }

    /// adb server 恢复（条件触发，绝不无条件 kill-server）：server 若
    /// 是终端/SSH 先拉起的，本地网络权限按那个身份判定，app 里
    /// mdns 查不到、connect 报 No route to host。无设备连接且
    /// 5 分钟内没恢复过时，由 app 身份重启一次 server 再重试。
    func recoverAdbServerIfNeeded() {
        guard !connected else { return }
        if let last = lastAdbServerRestartAt,
           Date().timeIntervalSince(last) < 300 { return }
        // 先占位防并发重复恢复；但真没杀成（检查时设备还在、
        // 随后才掉线）必须把占位还回去，否则 5 分钟冷却会把
        // 后续真恢复也挡掉，投屏一直连不上（2026-12-31 真机：
        // 启动瞬间设备还在、3 秒后掉线，恢复被冷却锁死 5 分钟）。
        let claimedAt = Date()
        lastAdbServerRestartAt = claimedAt
        DispatchQueue.global().async { [weak self] in
            let (_, out) = runCmd(ADB, ["devices"])
            let hasDevice = out.split(separator: "\n").contains {
                $0.contains("\tdevice")
            }
            if hasDevice {
                Task { @MainActor in
                    if self?.lastAdbServerRestartAt == claimedAt {
                        self?.lastAdbServerRestartAt = nil
                    }
                }
                return
            }
            // kill 前复查一次：后台检查期间手机可能刚连上
            // （2027-01-01 真机：07:25 已连接后恢复仍 kill-server，
            // 把刚通的连接打掉再重连）。复查到设备就放弃恢复。
            let (_, out2) = runCmd(ADB, ["devices"])
            if out2.split(separator: "\n").contains(where: {
                $0.contains("\tdevice")
            }) {
                Task { @MainActor in
                    if self?.lastAdbServerRestartAt == claimedAt {
                        self?.lastAdbServerRestartAt = nil
                    }
                }
                return
            }
            Task { @MainActor in
                self?.log("adb 服务疑似被其他身份占用（查不到手机/无路由），由本 App 重启一次后重试…")
            }
            _ = runCmd(ADB, ["kill-server"])
            _ = runCmd(ADB, ["start-server"])
            Thread.sleep(forTimeInterval: 1.5)
            Task { @MainActor in
                guard let self = self, !self.connected,
                      !self.manualDisconnect else { return }
                self.attemptedConnects = [:]
                self.autoReconnect()
            }
        }
    }

    /// 有没有自动重连的历史依据：连过（lastSerial）或配过同步。
    /// 都没有时不乱连附近陌生手机，等用户扫码/在发现列表点连接。
    var hasReconnectHistory: Bool {
        let last = UserDefaults.standard.string(forKey: "lastSerial") ?? ""
        return !last.isEmpty || !pairedPhones.isEmpty
    }

    /// 自动重连一轮：先查 adb mdns services 当前广播地址（无线调试
    /// 端口会轮换，旧 lastSerial 端口多半已失效），lastSerial 兜底。
    /// 启动未连接、掉线、手动重新连接都走这里；周期重试由
    /// scheduleAutoReconnect 退避排程（5/10/20/30/60/120 秒循环，不放弃）。
    func autoReconnect() {
        guard shouldAutoReconnect(connected: connected,
                                  manualDisconnect: manualDisconnect,
                                  hasHistory: hasReconnectHistory),
              !autoReconnectInFlight else { return }
        autoReconnectInFlight = true
        reconnectStatus = "正在自动重连：查找手机当前地址…"
        let last = UserDefaults.standard.string(forKey: "lastSerial")
        let bonjour = lastBonjourConnectAddress
        let fallbackHost = discovered.first(where: {
            !$0.host.isEmpty
        })?.host ?? pairedPhones.first?.phoneHost ?? ""
        DispatchQueue.global().async { [weak self] in
            let (_, out) = runCmd(ADB, ["mdns", "services"], timeout: 5)
            var mdns = adbMdnsAddresses(
                from: out, serviceType: "_adb-tls-connect._tcp")
            // Bonjour 上次解析到的当前地址也算 mDNS 当前地址：
            // adb mdns 空时周期重试靠它，不等浏览器再次回调。
            if !bonjour.isEmpty && !mdns.contains(bonjour) {
                mdns.append(bonjour)
            }
            mdns = mdns.filter(isUsableConnectAddress)
            if mdns.isEmpty {
                // 系统 Bonjour 兜底：adb mDNS 查不到、NWBrowser
                // 只解析出链路本地 IPv6 时，dns-sd 拿当前端口，
                // IP 用伴侣发现/配对记录里的手机地址。
                let (_, browseOut) = runCmd(
                    "/usr/bin/dns-sd",
                    ["-t", "2", "-B", "_adb-tls-connect._tcp"],
                    timeout: 4)
                for instance in parseDnsSdBrowseInstances(browseOut) {
                    let (_, lookupOut) = runCmd(
                        "/usr/bin/dns-sd",
                        ["-t", "3", "-L", instance,
                         "_adb-tls-connect._tcp"],
                        timeout: 5)
                    guard let found = parseDnsSdLookup(lookupOut)
                    else { continue }
                    var ip = fallbackHost
                    if ip.isEmpty {
                        let (_, addrOut) = runCmd(
                            "/usr/bin/dns-sd",
                            ["-t", "3", "-G", "v4", found.host],
                            timeout: 5)
                        ip = parseDnsSdAddress(addrOut) ?? ""
                    }
                    if !ip.isEmpty {
                        mdns.append("\(ip):\(found.port)")
                    }
                }
            }
            let candidates = reconnectCandidates(mdnsAddresses: mdns,
                                                 lastSerial: last)
            Task { @MainActor in
                guard let self = self else { return }
                self.autoReconnectInFlight = false
                if candidates.isEmpty {
                    self.reconnectStatus =
                        "还没找到手机：确认手机开着无线调试、和 Mac 同一个 Wi-Fi，会自动重试。"
                    self.log("自动重连：adb mDNS 没看到手机广播，靠系统 Bonjour 发现重试。")
                    self.startConnectBrowser()
                    self.recoverAdbServerIfNeeded()
                    self.scheduleAutoReconnect()
                    return
                }
                self.attemptAdbConnect(addresses: candidates,
                                       mdnsAddresses: Set(mdns),
                                       scheduleRetry: true)
            }
        }
    }

    /// 统一 adb connect 引擎（自动重连/配对后发现共用）：逐个试候选
    /// 地址，失败进冷却（冷却过可重试，不再永久拉黑同一地址）；
    /// mDNS 当前地址连续失败 ≥3 次判定配对失效，出明确提示横幅
    /// 一键直达原生扫码。成功更新 lastSerial 并清失效判定。
    func attemptAdbConnect(addresses: [String],
                           mdnsAddresses: Set<String>,
                           scheduleRetry: Bool = false) {
        guard !connected, !manualDisconnect, !autoReconnectInFlight
        else { return }
        let now = Date()
        let due = addresses.filter {
            !connectAttemptOnCooldown(
                lastAttemptAt: attemptedConnects[$0]?
                    .timeIntervalSince1970,
                now: now.timeIntervalSince1970)
        }
        guard !due.isEmpty else {
            if scheduleRetry { scheduleAutoReconnect() }
            return
        }
        autoReconnectInFlight = true
        for addr in due { attemptedConnects[addr] = now }
        reconnectStatus = "正在自动重连手机（\(due[0])）…"
        DispatchQueue.global().async { [weak self] in
            var connectedAddr: String? = nil
            var failures: [(addr: String, out: String)] = []
            for addr in due {
                let (_, out) = runCmd(ADB, ["connect", addr], timeout: 10)
                if adbConnectSucceeded(out) {
                    connectedAddr = addr
                    break
                }
                failures.append((addr, out))
            }
            let foundAddr = connectedAddr
            let failed = failures
            Task { @MainActor in
                guard let self = self else { return }
                self.autoReconnectInFlight = false
                if let addr = foundAddr {
                    self.mdnsConnectFailures = 0
                    self.pairingExpiredHint = false
                    self.pairingExpiredToasted = false
                    self.reconnectStatus = ""
                    UserDefaults.standard.set(addr, forKey: "lastSerial")
                    self.log("已自动连接手机 \(addr)。")
                    self.refresh()
                    return
                }
                let mdnsFailed = failed.contains {
                    mdnsAddresses.contains($0.addr)
                }
                if mdnsFailed {
                    self.mdnsConnectFailures += 1
                }
                for failure in failed {
                    let raw = failure.out
                        .trimmingCharacters(in: .whitespacesAndNewlines)
                        .split(separator: "\n").first.map(String.init)
                        ?? ""
                    self.log("连接手机 \(failure.addr) 没成功（\(raw)）："
                             + humanErrorText(failure.out,
                                              context: .connect))
                }
                if pairingExpiredSuspected(
                    mdnsSeen: !mdnsAddresses.isEmpty,
                    consecutiveMdnsFailures: self.mdnsConnectFailures,
                    lastFailureText: failed.map(\.out)
                        .joined(separator: "\n")) {
                    self.pairingExpiredHint = true
                    self.reconnectStatus = pairingExpiredHintText
                    self.qrStatus = pairingExpiredHintText
                        + "（手机：开发者选项 > 无线调试 > 使用二维码配对设备，扫下面这个码）"
                    if !self.pairingExpiredToasted {
                        self.pairingExpiredToasted = true
                        self.toast(pairingExpiredHintText, ok: false)
                    }
                } else if mdnsFailed {
                    let failureText = failed.map(\.out)
                        .joined(separator: "\n").lowercased()
                    self.reconnectStatus =
                        failureText.contains("connection refused")
                        ? "手机无线调试好像没开（连接被拒）：在手机开发者选项里打开无线调试，开了会自动连上。"
                        : "看到手机了但还没连上，正在自动重试…"
                }
                self.refresh()
                // daemon 被终端/SSH 身份拉起时 connect 也可能只报
                // generic failed（非 No route），mDNS 活地址连续
                // 失败 ≥3 次同样触发一次 daemon 恢复（内部 5 分钟
                // 节流，无设备才杀；配对真失效时恢复后仍会出扫码提示）。
                if failed.contains(where: {
                    $0.out.lowercased().contains("no route to host")
                }) || (mdnsFailed && self.mdnsConnectFailures >= 3) {
                    self.recoverAdbServerIfNeeded()
                }
                if scheduleRetry { self.scheduleAutoReconnect() }
            }
        }
    }

    // MARK: Agent 接入（本地协议 49323，见 docs/agent-protocol.md）

    /// token 文件 ~/.twinlink/agent-token（与 agent/core.mjs 同一文件同一格式）。
    var agentTokenFile: URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".twinlink/agent-token")
    }

    /// 读 token；没有则生成 32 字节 hex 落盘（权限 600）。
    func loadOrCreateAgentToken() -> String {
        if let existing = try? String(contentsOf: agentTokenFile, encoding: .utf8) {
            let trimmed = existing.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { return trimmed }
        }
        return resetAgentTokenValue()
    }

    @discardableResult
    func resetAgentTokenValue() -> String {
        var bytes = [UInt8](repeating: 0, count: 32)
        _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        let token = bytes.map { String(format: "%02x", $0) }.joined()
        let dir = agentTokenFile.deletingLastPathComponent()
        try? FileManager.default.createDirectory(
            at: dir, withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700])
        try? (token + "\n").write(to: agentTokenFile, atomically: true, encoding: .utf8)
        try? FileManager.default.setAttributes(
            [.posixPermissions: 0o600], ofItemAtPath: agentTokenFile.path)
        return token
    }

    /// 找 agent/ 目录：App 资源包优先，其次 ~/phone-link-agent 等常见位置。
    func findAgentDir() -> String? {
        var candidates: [String] = []
        if let resource = Bundle.main.resourcePath {
            candidates.append(resource + "/agent")
        }
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        candidates.append(home + "/phone-link-agent")
        candidates.append(home + "/TwinLink/agent")
        candidates.append(home + "/workspace/phone-link-open/agent")
        return candidates.first {
            FileManager.default.fileExists(atPath: $0 + "/server.mjs")
        }
    }

    func findSkillPath(agentDir: String?) -> String? {
        var candidates: [String] = []
        if let resource = Bundle.main.resourcePath {
            candidates.append(resource + "/skills/twinlink/SKILL.md")
        }
        if let agentDir {
            let parent = (agentDir as NSString).deletingLastPathComponent
            candidates.append(parent + "/skills/twinlink/SKILL.md")
        }
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        candidates.append(home + "/workspace/phone-link-open/skills/twinlink/SKILL.md")
        return candidates.first { FileManager.default.fileExists(atPath: $0) }
    }

    /// 刷新接入卡状态：token/目录/服务探活（HTTP health 带 token）。
    func refreshAgentAccess() {
        let token = loadOrCreateAgentToken()
        agentToken = token
        let dir = findAgentDir()
        agentDir = dir
        agentSkillPath = findSkillPath(agentDir: dir)
        var request = URLRequest(url: URL(string: AGENT_API_ADDRESS + "/health")!)
        request.timeoutInterval = 1.5
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        URLSession.shared.dataTask(with: request) { _, response, _ in
            let running = (response as? HTTPURLResponse)?.statusCode == 200
            Task { @MainActor in self.agentServiceRunning = running }
        }.resume()
    }

    func copyAgentText(_ text: String, label: String) {
        let pb = NSPasteboard.general
        pb.clearContents()
        pb.setString(text, forType: .string)
        agentStatus = "已复制\(label)，发给你的 Agent 即可。"
        log("Agent 接入：\(label)已复制到剪贴板。")
    }

    func resetAgentToken() {
        agentToken = resetAgentTokenValue()
        agentStatus = "token 已重置，旧 token 立即失效（已接入的 Agent 要换新 token）。"
        log("Agent token 已重置。")
        refreshAgentAccess()
    }

    /// 启动独立服务：node <agentDir>/server.mjs（分离进程，常驻 49323）。
    func startAgentService() {
        guard let dir = agentDir ?? findAgentDir() else {
            agentStatus = "没找到 agent 服务文件（agent/server.mjs）：把 agent 目录放到 ~/phone-link-agent 后再试。"
            return
        }
        agentDir = dir
        // node 优先用 App 包内自带的（装一个 App 就能用，不依赖系统预装）
        var nodeCandidates: [String] = []
        if let res = Bundle.main.resourcePath {
            nodeCandidates.append(res + "/tools/node")
        }
        nodeCandidates += ["/usr/local/bin/node", "/opt/homebrew/bin/node"]
        guard let node = nodeCandidates.first(where: {
            FileManager.default.isExecutableFile(atPath: $0)
        }) else {
            agentStatus = "没找到 node 运行时：随包 node 缺失且系统未装 Node >= 18，请重装 TwinLink。"
            return
        }
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: node)
        proc.arguments = [dir + "/server.mjs", "--port", "49323"]
        var env = ProcessInfo.processInfo.environment
        env["TWINLINK_ADB"] = ADB
        if proxyConfig.isUsable {
            let scheme = proxyConfig.type == "socks5" ? "socks5" : "http"
            let auth = proxyConfig.username.isEmpty ? ""
                : "\(proxyConfig.username):\(proxyPassword)@"
            let proxyURL = "\(scheme)://\(auth)\(proxyConfig.host):\(proxyConfig.port)"
            env["HTTP_PROXY"] = proxyURL
            env["HTTPS_PROXY"] = proxyURL
            env["NO_PROXY"] = proxyConfig.bypass.joined(separator: ",")
        }
        proc.environment = env
        proc.standardOutput = FileHandle.nullDevice
        proc.standardError = FileHandle.nullDevice
        do {
            try proc.run()
            agentServiceProc = proc
            agentStatus = "Agent 独立服务启动中（49323）…"
            log("Agent 独立服务已拉起：\(dir)/server.mjs")
        } catch {
            agentStatus = "启动 Agent 服务失败：\(humanErrorText(error.localizedDescription, context: .agent))"
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { self.refreshAgentAccess() }
    }

    /// 停止独立服务：只停本 App 拉起的；外部进程如实说明。
    func stopAgentService() {
        if let proc = agentServiceProc, proc.isRunning {
            proc.terminate()
            agentServiceProc = nil
            agentStatus = "Agent 独立服务已停止。"
            log("Agent 独立服务已停止。")
        } else if agentServiceRunning {
            agentStatus = "独立服务不是本 App 启动的，请在启动它的终端停（Ctrl+C）。"
        } else {
            agentStatus = "Agent 独立服务本来就没在跑。"
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { self.refreshAgentAccess() }
    }
}
