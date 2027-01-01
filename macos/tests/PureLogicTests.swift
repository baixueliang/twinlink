import Darwin
import Foundation

// TwinLink macOS 纯逻辑测试（无 XCTest 依赖，swiftc 直接编译运行）。
// 运行：macos/tests/run-tests.sh
// 覆盖 Sources/PureLogic.swift 的命令拼接与输出解析，含异常输入不崩、
// 掉线/unauthorized/offline/多设备/乱码等场景的判定。

@main
struct PureLogicTests {
    static var failures = 0
    static var checks = 0

    static func expect(_ condition: Bool, _ label: String) {
        checks += 1
        if !condition {
            failures += 1
            print("FAIL: \(label)")
        }
    }

    static func expectEqual<T: Equatable>(_ actual: T, _ expected: T, _ label: String) {
        checks += 1
        if actual != expected {
            failures += 1
            print("FAIL: \(label) — 期望 \(expected)，实际 \(actual)")
        }
    }

    static func main() {
        testQrPayload()
        testShellQuoting()
        testStatScriptAndParsing()
        testMirrorArgs()
        testParseDevices()
        testBatteryAndDf()
        testPairAndConnType()
        testProxyParsing()
        testDisplayNameAndAlbum()
        testAgentAccess()
        testTwinSettings()
        testPairedPhonesAndAllDevices()
        testConnectRequestAndLAN()
        testReceiverHTTPParsing()
        testDesktopPairing()
        testMirrorBarAndMisc()
        testScanMergeAndHotspot()
        testSendKindAndProxyConfig()
        testNavChannelMirrorBar()
        testBatch3HumanError()
        testBatch3MultiDevice()
        testAdbDedupe()
        testCompanionCheck()
        testTunBlockDiagnosis()
        testBatch5Fixes()
        testPasteAndBroadcastDedupe()
        testNativeMirror()
        testAutoReconnect()

        if failures > 0 {
            print("纯逻辑测试失败：\(failures)/\(checks) 项未通过")
            exit(1)
        }
        print("纯逻辑测试全部通过：\(checks) 项")
    }

    static func testQrPayload() {
        expectEqual(qrPayload(service: "adb-abc123", code: "x9y8z7w6"),
                    "WIFI:T:ADB;S:adb-abc123;P:x9y8z7w6;;", "qrPayload 格式")
    }

    static func testShellQuoting() {
        expectEqual(shellQuoted("/sdcard/Download/my file.txt"),
                    "'/sdcard/Download/my file.txt'", "shellQuoted 空格路径")
        expectEqual(shellQuoted("/sdcard/it's.txt"),
                    "'/sdcard/it'\\''s.txt'", "shellQuoted 单引号转义")
        expectEqual(escapeSingleQuotes("a'b'c"), "a'\\''b'\\''c", "escapeSingleQuotes 多个单引号")
        expectEqual(escapeSingleQuotes("没有引号"), "没有引号", "escapeSingleQuotes 无引号不变")
    }

    static func testStatScriptAndParsing() {
        // 回归：目录必须引用，含空格目录 stat 脚本才不会拆路径。
        expect(statScript(dir: "/sdcard/Download").contains("'/sdcard/Download'/*"),
               "statScript 引用目录")
        expect(statScript(dir: "/sdcard/My Folder").contains("'/sdcard/My Folder'/*"),
               "statScript 引用含空格目录")
        expect(statScript(dir: "/sdcard/Download").contains("stat -c '%F|%Y|%s|%n'"),
               "statScript 格式串")

        let out = """
        directory|1700000000|4096|/sdcard/Download/子 文件夹
        regular file|1700001000|12345|/sdcard/Download/a|b.txt
        broken line
        regular file|bad-mtime|bad-size|/sdcard/Download/c.txt
        """
        let entries = parseStatOutput(out)
        expectEqual(entries.count, 3, "parseStatOutput 跳过坏行")
        expectEqual(entries[0].kind, "directory", "parseStatOutput 类型")
        expectEqual(entries[0].path, "/sdcard/Download/子 文件夹", "parseStatOutput 中文空格路径")
        expectEqual(entries[1].path, "/sdcard/Download/a|b.txt", "parseStatOutput 路径含竖线")
        expectEqual(entries[1].size, 12345, "parseStatOutput 大小")
        expect(entries[2].mtime == nil, "parseStatOutput 坏 mtime 为 nil")
        expectEqual(entries[2].size, 0, "parseStatOutput 坏 size 为 0")
        expectEqual(parseStatOutput("").count, 0, "parseStatOutput 空输出")
        expectEqual(parseStatOutput("乱码\u{FFFD}\u{FFFD}\n???").count, 0, "parseStatOutput 乱码不崩")
    }

    static func testMirrorArgs() {
        let balanced = twinLinkMirrorArgs(
            serial: "192.168.1.10:37123", quality: "均衡",
            stayAwake: true, screenOff: false, clipboardSync: true,
            recordPath: nil)
        expectEqual(balanced,
                    ["-s", "192.168.1.10:37123", "--window-title", "手机投屏",
                     "--max-size", "1440", "--video-bit-rate", "8M", "--max-fps", "60",
                     "--stay-awake"],
                    "mirrorArgs 均衡档")

        let smooth = twinLinkMirrorArgs(
            serial: "S", quality: "流畅",
            stayAwake: false, screenOff: true, clipboardSync: false,
            recordPath: nil)
        expect(smooth.contains("1024") && smooth.contains("2M") && smooth.contains("30"),
               "mirrorArgs 流畅档")
        expect(smooth.contains("--turn-screen-off"), "mirrorArgs 熄屏开关")
        expect(smooth.contains("--no-clipboard-autosync"), "mirrorArgs 剪贴板关")
        expect(!smooth.contains("--stay-awake"), "mirrorArgs 不常亮")

        let clear = twinLinkMirrorArgs(
            serial: "S", quality: "清晰",
            stayAwake: true, screenOff: false, clipboardSync: true,
            recordPath: "/Users/you/Desktop/手机录屏.mp4")
        expect(clear.contains("1920") && clear.contains("16M"), "mirrorArgs 清晰档")
        expectEqual(Array(clear.suffix(2)),
                    ["--record", "/Users/you/Desktop/手机录屏.mp4"],
                    "mirrorArgs 录屏路径在末尾")

        // 未知画质回退均衡档，不崩。
        let unknown = twinLinkMirrorArgs(
            serial: "S", quality: "不存在的档位",
            stayAwake: false, screenOff: false, clipboardSync: true,
            recordPath: nil)
        expect(unknown.contains("1440"), "mirrorArgs 未知画质回退均衡")

        // 录屏文件名格式（固定时区避免测试机时区影响：只验形态）。
        let name = recordFileName(date: Date(timeIntervalSince1970: 1_767_000_000))
        expect(name.hasPrefix("手机录屏-") && name.hasSuffix(".mp4") && name.count == 24,
               "recordFileName 形态：\(name)")
    }

    static func testParseDevices() {
        let online = """
        List of devices attached
        192.168.1.10:37123\tdevice product:demo model:Demo_Phone device:demo transport_id:1

        """
        var parsed = parseDevicesOutput(online)
        expectEqual(parsed.serial, "192.168.1.10:37123", "devices 在线 serial")
        expectEqual(parsed.model, "Demo_Phone", "devices 在线 model")
        expectEqual(parsed.unauthorized, false, "devices 在线非 unauthorized")

        parsed = parseDevicesOutput("List of devices attached\n\n")
        expect(parsed.serial == nil && !parsed.unauthorized, "devices 空（掉线）")

        parsed = parseDevicesOutput("List of devices attached\nXYZ987\tunauthorized transport_id:3\n")
        expect(parsed.serial == nil && parsed.unauthorized, "devices unauthorized")

        parsed = parseDevicesOutput("List of devices attached\n192.168.1.10:37123\toffline transport_id:2\n")
        expect(parsed.serial == nil && !parsed.unauthorized, "devices offline 视为未连接")

        // 多设备：取第一台 device，unauthorized 并存也报告。
        let multi = """
        List of devices attached
        XYZ987\tunauthorized transport_id:1
        R5CX123ABC\tdevice product:panther model:Pixel_8 device:panther transport_id:2
        192.168.1.10:37123\tdevice product:demo model:Demo_Phone device:demo transport_id:3
        """
        parsed = parseDevicesOutput(multi)
        expectEqual(parsed.serial, "R5CX123ABC", "devices 多设备取第一台 device")
        expectEqual(parsed.unauthorized, true, "devices 多设备报告 unauthorized 并存")

        // mDNS 名含空格。
        parsed = parseDevicesOutput(
            "List of devices attached\nadb-mock123 (2)\tdevice product:demo model:Demo_Phone transport_id:1\n")
        expectEqual(parsed.serial, "adb-mock123 (2)", "devices mDNS 空格 serial")

        // daemon 行与乱码不崩、不误判。
        parsed = parseDevicesOutput("* daemon started successfully\nList of devices attached\n")
        expect(parsed.serial == nil, "devices daemon 行跳过")
        parsed = parseDevicesOutput("乱码\u{FFFD}\n???\t???\n")
        expect(parsed.serial == nil && !parsed.unauthorized, "devices 乱码不误判")
        parsed = parseDevicesOutput("")
        expect(parsed.serial == nil, "devices 空字符串")

        let presence = devicePresence(in: online)
        expect(presence.hasDevice && !presence.hasUnauthorized, "devicePresence 在线")
        let unauthPresence = devicePresence(
            in: "List of devices attached\nXYZ987\tunauthorized\n")
        expect(!unauthPresence.hasDevice && unauthPresence.hasUnauthorized,
               "devicePresence unauthorized")
    }

    static func testBatteryAndDf() {
        expectEqual(batteryLevel(from: "  AC powered: false\n  level: 86\n"), 86, "battery 86")
        expectEqual(batteryLevel(from: "  level: 0\n"), 0, "battery 0")
        expectEqual(batteryLevel(from: "no level here"), nil, "battery 缺失")
        expectEqual(batteryLevel(from: "level: abc\nlevel: 42\n"), 42, "battery 坏行后继续找")

        let df = dfGB(from: "Filesystem 1K-blocks Used Available Use% Mounted on\n"
            + "/dev/fuse 104857600 52428800 52428800 50% /storage/emulated\n")
        expect(df != nil && abs(df!.totalGB - 100) < 0.01 && abs(df!.usedGB - 50) < 0.01,
               "df 容量换算")
        expect(dfGB(from: "garbage") == nil, "df 乱码为 nil")
        expect(dfGB(from: "Filesystem\n/dev/fuse 0 0 0 0% /sdcard\n") == nil, "df 总量 0 为 nil")
    }

    static func testPairAndConnType() {
        expect(pairSucceeded(rc: 0, out: "Successfully paired to 192.168.1.10:37123 [guid=x]"),
               "pair 成功")
        expect(!pairSucceeded(rc: 1, out: "Failed: Unable to start pairing client."),
               "pair 失败退出码")
        expect(!pairSucceeded(rc: 0, out: "Failed: Unable to start pairing client."),
               "pair 失败文案")
        expectEqual(connectionTypeName(forSerial: "192.168.1.10:37123"), "Wi-Fi", "connType IP")
        expectEqual(connectionTypeName(forSerial: "adb-abc._adb-tls-connect._tcp"), "Wi-Fi",
                    "connType mDNS")
        expectEqual(connectionTypeName(forSerial: "R5CX123ABC"), "USB", "connType USB")
        let mdns = "List of discovered mdns services\n"
            + "adb-xyz123\t_adb-tls-pairing._tcp\t192.168.1.115:39587\n"
            + "adb-EXAMPLE123456-bKDmiO\t_adb-tls-connect._tcp\t192.168.1.115:38183\n"
            + "adb-EXAMPLE123456-bKDmiO (2)\t_adb-tls-connect._tcp\t192.168.1.115:42769\n"
        expectEqual(adbMdnsAddresses(from: mdns, serviceType: "_adb-tls-pairing._tcp",
                                     serviceName: "adb-xyz123"),
                    ["192.168.1.115:39587"], "mdns pairing 地址")
        expectEqual(adbMdnsAddresses(from: mdns, serviceType: "_adb-tls-connect._tcp").count,
                    2, "mdns connect 地址数")
        expect(pairFailureText("error: protocol fault (couldn't read status message)")
                   .contains("刷新二维码"), "protocol fault 人话化")

    }

    static func testProxyParsing() {
        var proxy = parseProxyOutput("Enabled: Yes\nServer: 127.0.0.1\nPort: 7897\n")
        expect(proxy.enabled && proxy.address == "127.0.0.1:7897", "proxy 开启解析")
        proxy = parseProxyOutput("Enabled: No\nServer: \nPort: 0\n")
        expect(!proxy.enabled && proxy.address == "", "proxy 关闭解析")

        expectEqual(parseBypassList("127.0.0.1\n192.168.0.0/16\n*.local\n"),
                    ["127.0.0.1", "192.168.0.0/16", "*.local"], "bypass 列表解析")
        expectEqual(parseBypassList("There aren't any bypass domains set on Wi-Fi.\n"),
                    [], "bypass 空列表提示句")

        let required = ["192.168.0.0/16", "10.0.0.0/8", "*.local", "<local>"]
        expectEqual(missingBypass(list: ["example.com", "*.local"], required: required),
                    ["192.168.0.0/16", "10.0.0.0/8", "<local>"], "bypass 缺项")
        expectEqual(mergeBypass(existing: ["example.com", "*.local"], required: required),
                    ["example.com", "*.local", "192.168.0.0/16", "10.0.0.0/8", "<local>"],
                    "bypass 合并保留已有顺序")
        expectEqual(mergeBypass(existing: required, required: required), required,
                    "bypass 已齐全不重复")
    }

    static func testDisplayNameAndAlbum() {
        let known = ["com.tencent.mm": "微信"]
        expectEqual(displayName(forPackage: "com.tencent.mm", knownNames: known), "微信",
                    "displayName 已知包名")
        expectEqual(displayName(forPackage: "com.example.demo", knownNames: known), "Demo",
                    "displayName 未知包名首字母大写")
        expect(isAlbumMediaFile(name: "IMG_0001.JPG"), "album 大写扩展名")
        expect(isAlbumMediaFile(name: "clip.mov"), "album 视频")
        expect(!isAlbumMediaFile(name: "notes.txt"), "album 非媒体")
        expect(!isAlbumMediaFile(name: "noextension"), "album 无扩展名")
    }

    static func testAgentAccess() {
        let sentence = agentSkillSentence(skillPath: "/repo/skills/twinlink/SKILL.md")
        expect(sentence.contains("请用 TwinLink 操作我的手机，先按这个链接装 skill 并确认手机在线"),
               "skill 标准句")
        expect(sentence.contains(
            "https://github.com/baixueliang/twinlink-skill/blob/main/skills/twinlink/SKILL.md"),
               "skill 标准句带 GitHub 链接")
        expect(agentSkillSentence(skillPath: nil) == sentence,
               "skill 标准句不依赖本地路径")
        let mcp = agentMcpConfig(agentDir: "/repo/agent")
        expect(mcp.contains("\"twinlink\"") && mcp.contains("/repo/agent/mcp.mjs"),
               "MCP 配置指向 mcp.mjs")
        let cli = agentCliExamples(agentDir: "/repo/agent")
        expect(cli.contains("twinlink.mjs device-info"), "CLI 示例先查连接")
        expect(cli.contains("--confirm"), "CLI 示例含危险确认")
        let http = agentHttpExamples(token: "abc123")
        expect(http.contains("http://127.0.0.1:49323/agent/v1"), "HTTP 示例带地址")
        expect(http.contains("Bearer abc123"), "HTTP 示例带 token")
        expect(http.contains("409"), "HTTP 示例含危险确认说明")
    }

    static func testTwinSettings() {
        let def = TwinSettings()
        expect(def.clipboardDesktopToPhone && def.clipboardPhoneToDesktop
               && def.notificationSync && def.notificationMode == "all"
               && def.importantApps.count == 8 && def.verificationCodeAlways, "settings 默认全开 mode=all")
        // 部分合并：只改一个字段，其余保留
        let merged = def.merging(partialJSON: Data(
            #"{"clipboardDesktopToPhone":false}"#.utf8))
        expect(merged?.clipboardDesktopToPhone == false
               && merged?.clipboardPhoneToDesktop == true
               && merged?.notificationSync == true, "settings 部分合并保留其余")
        // 非法 mode / 类型错误字段忽略，不冲掉好设置
        let bad = def.merging(partialJSON: Data(
            #"{"notificationMode":"bogus","notificationSync":"yes","unknown":1}"#.utf8))
        expect(bad?.notificationMode == "all" && bad?.notificationSync == true,
               "settings 非法字段忽略")
        expect(def.merging(partialJSON: Data("not json".utf8)) == nil,
               "settings 坏 JSON 返回 nil")
        // 完整 JSON 往返
        var custom = TwinSettings()
        custom.notificationMode = "important"
        custom.importantApps = ["com.tencent.mm"]
        let round = TwinSettings.from(jsonData: custom.jsonData())
        expectEqual(round, custom, "settings JSON 往返")
        // 通知过滤三模式
        expect(def.shouldShowNotification(packageName: "com.x", isVerificationCode: false),
               "通知 all 全弹")
        var off = def; off.notificationSync = false
        expect(!off.shouldShowNotification(packageName: "com.x", isVerificationCode: true),
               "通知同步关不弹")
        var code = def; code.notificationMode = "code"
        expect(code.shouldShowNotification(packageName: "com.x", isVerificationCode: true)
               && !code.shouldShowNotification(packageName: "com.x", isVerificationCode: false),
               "通知 code 只弹验证码")
        expect(custom.shouldShowNotification(packageName: "com.tencent.mm",
                                             isVerificationCode: false),
               "通知 important 名单内弹")
        expect(!custom.shouldShowNotification(packageName: "com.other",
                                              isVerificationCode: false),
               "通知 important 名单外不弹")
        expect(custom.shouldShowNotification(packageName: "com.bank",
                                             isVerificationCode: true),
               "通知 important 验证码例外弹")
        expectEqual(parseImportantApps("com.a, com.b，com.a\ncom.c; com.d"),
                    ["com.a", "com.b", "com.c", "com.d"], "importantApps 解析去重")
        expectEqual(parseImportantApps("  "), [], "importantApps 空")
    }

    static func testPairedPhonesAndAllDevices() {
        func phone(_ host: String, _ name: String) -> PairedPhone {
            PairedPhone(token: "t-\(host)", phoneHost: host,
                        phonePort: 49322, phoneName: name)
        }
        var list: [PairedPhone] = []
        for i in 1...5 { list = upsertPairedPhone(list, phone("192.168.1.\(i)", "P\(i)")) }
        expectEqual(list.count, 4, "配对列表上限 4")
        expectEqual(list.first?.phoneName, "P5", "配对新设备排最前")
        expect(!list.contains(where: { $0.phoneName == "P1" }), "配对超限砍最旧")
        list = upsertPairedPhone(list, phone("192.168.1.5", "P5新名"))
        expectEqual(list.count, 4, "同 host 更新不增数")
        expectEqual(list.first?.phoneName, "P5新名", "同 host 更新名字/token")

        let multi = """
        List of devices attached
        R5CX123ABC\tdevice product:panther model:Pixel_8 transport_id:1
        192.168.1.10:37123\tdevice product:demo model:Demo_Phone transport_id:2
        XYZ987\tunauthorized transport_id:3
        192.168.1.11:37123\toffline transport_id:4
        """
        let all = parseAllDevicesOutput(multi)
        expectEqual(all.count, 2, "全部设备只收 device 状态")
        expectEqual(all[0].serial, "R5CX123ABC", "全部设备第一台 serial")
        expectEqual(all[1].model, "Demo_Phone", "全部设备第二台 model")
        expectEqual(parseAllDevicesOutput("").count, 0, "全部设备空输出")
    }

    static func testConnectRequestAndLAN() {
        let body = connectRequestBody(desktopName: "MacBook",
                                      desktopHost: "192.168.1.2", desktopPort: 49321)
        let obj = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any]
        expect(obj?["desktopName"] as? String == "MacBook"
               && obj?["desktopHost"] as? String == "192.168.1.2"
               && obj?["desktopPort"] as? Int == 49321, "connect-request 请求体")
        expectEqual(connectOutcome(status: 200, data: Data(
            #"{"token":"abc","phoneName":"手机A","phonePort":49322}"#.utf8)),
            .paired(token: "abc", phoneName: "手机A", phonePort: 49322),
            "connect 200 配对成功")
        expectEqual(connectOutcome(status: 403, data: Data(
            #"{"error":{"code":"rejected"}}"#.utf8)), .rejected, "connect 403 拒绝")
        expectEqual(connectOutcome(status: 408, data: Data()), .timedOut,
                    "connect 408 超时")
        if case .failed = connectOutcome(status: 200, data: Data("{}".utf8)) {
            expect(true, "connect 200 无 token 判失败")
        } else {
            expect(false, "connect 200 无 token 判失败")
        }
        for host in ["192.168.1.10", "10.0.0.5", "172.16.0.1", "172.31.255.1",
                     "127.0.0.1", "169.254.1.1", "100.64.0.1", "localhost", "::1"] {
            expect(isPrivateLANHost(host), "私网判定 \(host)")
        }
        for host in ["8.8.8.8", "172.32.0.1", "192.169.1.1", "example.com", "",
                     "999.1.1.1", "100.128.0.1"] {
            expect(!isPrivateLANHost(host), "非私网判定 \(host)")
        }
    }

    static func testReceiverHTTPParsing() {
        let raw = "POST /v1/settings HTTP/1.1\r\nHost: 192.168.1.2:49321\r\n"
            + "Authorization: Bearer tok123\r\nContent-Length: 2\r\n\r\n{}"
        let data = Data(raw.utf8)
        let head = parseHTTPRequestHead(data)
        expect(head?.method == "POST" && head?.path == "/v1/settings",
               "HTTP 头方法与路径")
        expectEqual(head?.contentLength, 2, "HTTP content-length")
        expectEqual(bearerToken(from: head?.headers ?? [:]), "tok123",
                    "Bearer token 提取")
        expect(httpRequestComplete(data) != nil, "HTTP 请求收齐")
        expect(httpRequestComplete(Data(raw.dropLast(1).utf8)) == nil,
               "HTTP 体没收齐返回 nil")
        expect(parseHTTPRequestHead(Data("GET /v1/ping HTTP/1.1\r\n".utf8)) == nil,
               "HTTP 头不完整返回 nil")
        expectEqual(bearerToken(from: [:]), "", "无 Authorization 返回空")
        expectEqual(sanitizeReceiverFilename("../../etc/passwd"), "passwd",
                    "文件名防路径穿越")
        expectEqual(sanitizeReceiverFilename("a/b\\c:d?.txt"), "c_d_.txt",
                    "文件名清洗非法字符")
        expectEqual(sanitizeReceiverFilename("..."), "未命名文件", "文件名全点兜底")
        expectEqual(sanitizeReceiverFilename("照片 1.jpg"), "照片 1.jpg",
                    "文件名中文空格保留")
    }

    static func testDesktopPairing() {
        // 配对码生成：6 位补零、取模
        expectEqual(pairingCode(fromRandomValue: 42), "000042", "配对码补零")
        expectEqual(pairingCode(fromRandomValue: 123456), "123456", "配对码 6 位")
        expectEqual(pairingCode(fromRandomValue: 1_000_000), "000000", "配对码取模")
        expectEqual(pairingCode(fromRandomValue: 999_999), "999999", "配对码最大值")

        // 二维码 JSON 组装：字段顺序与协议一致、特殊字符转义、可解析回读
        let payload = desktopPairingQRPayload(name: "MacBook", host: "192.168.1.2",
                                              port: 49321, code: "123456")
        expectEqual(payload,
                    #"{"app":"twinlink","v":1,"role":"desktop","name":"MacBook","host":"192.168.1.2","port":49321,"code":"123456"}"#,
                    "桌面配对二维码 JSON")
        let obj = (try? JSONSerialization.jsonObject(with: Data(payload.utf8)))
            as? [String: Any]
        expect(obj?["app"] as? String == "twinlink" && obj?["v"] as? Int == 1
               && obj?["role"] as? String == "desktop"
               && obj?["name"] as? String == "MacBook"
               && obj?["host"] as? String == "192.168.1.2"
               && obj?["port"] as? Int == 49321
               && obj?["code"] as? String == "123456", "二维码 JSON 字段回读")
        let tricky = desktopPairingQRPayload(name: "老\"板\\Mac\n", host: "10.0.0.2",
                                             port: 49321, code: "000001")
        let trickyObj = (try? JSONSerialization.jsonObject(with: Data(tricky.utf8)))
            as? [String: Any]
        expectEqual(trickyObj?["name"] as? String, "老\"板\\Mac\n",
                    "二维码 JSON 名字转义往返")

        // 状态机：倒计时、错码计数、成功一次性
        let t0 = Date(timeIntervalSince1970: 1_767_000_000)
        var challenge = DesktopPairingChallenge(code: "123456", now: t0)
        expectEqual(challenge.remainingSeconds(now: t0), 300, "配对码 5 分钟有效")
        expectEqual(challenge.remainingSeconds(now: t0.addingTimeInterval(61)), 239,
                    "配对码倒计时递减")
        expectEqual(challenge.attempt(submitted: "000000", now: t0),
                    .invalid(remainingAttempts: 4), "错码还可再试 4 次")
        expectEqual(PairAttemptOutcome.invalid(remainingAttempts: 4).httpStatus, 403,
                    "错码 HTTP 403")
        expectEqual(PairAttemptOutcome.invalid(remainingAttempts: 4).errorCode,
                    "pairing_invalid", "错码 error.code")
        expectEqual(challenge.attempt(submitted: " 123456 ", now: t0), .success,
                    "正确码配对成功（容忍空格）")
        expectEqual(challenge.remainingSeconds(now: t0), 0, "成功后倒计时归零")
        expectEqual(challenge.attempt(submitted: "123456", now: t0), .expired,
                    "配对码一次性，复用判失效")
        expectEqual(PairAttemptOutcome.expired.httpStatus, 401, "失效 HTTP 401")
        expectEqual(PairAttemptOutcome.expired.errorCode, "pairing_expired",
                    "失效 error.code")

        // 过期：到期时刻（含边界）正确码也失效，且不计失败次数
        var expiring = DesktopPairingChallenge(code: "123456", now: t0)
        expectEqual(expiring.attempt(submitted: "123456",
                                     now: t0.addingTimeInterval(300)), .expired,
                    "配对码到期边界失效")
        expectEqual(expiring.failedAttempts, 0, "过期尝试不计失败次数")
        expectEqual(expiring.remainingSeconds(now: t0.addingTimeInterval(301)), 0,
                    "过期后剩余 0 秒")

        // 失败 5 次作废：第 5 次起 too_many_attempts，之后正确码也不行
        var limited = DesktopPairingChallenge(code: "123456", now: t0)
        for remaining in [4, 3, 2, 1] {
            expectEqual(limited.attempt(submitted: "999999", now: t0),
                        .invalid(remainingAttempts: remaining),
                        "连续错码剩余 \(remaining) 次")
        }
        expectEqual(limited.attempt(submitted: "999999", now: t0),
                    .tooManyAttempts, "第 5 次失败作废")
        expectEqual(PairAttemptOutcome.tooManyAttempts.httpStatus, 403,
                    "作废 HTTP 403")
        expectEqual(PairAttemptOutcome.tooManyAttempts.errorCode,
                    "too_many_attempts", "作废 error.code")
        expectEqual(limited.attempt(submitted: "123456", now: t0),
                    .tooManyAttempts, "作废后正确码也拒绝")
        expect(limited.voided && !limited.consumed, "作废状态标记")

        // 倒计时文案
        expectEqual(pairingCountdownText(remainingSeconds: 299), "4:59", "倒计时 4:59")
        expectEqual(pairingCountdownText(remainingSeconds: 60), "1:00", "倒计时 1:00")
        expectEqual(pairingCountdownText(remainingSeconds: 9), "0:09", "倒计时补零")
        expectEqual(pairingCountdownText(remainingSeconds: 0), "已过期", "倒计时过期")
        // 进入 App 扫码区自动刷新：首次必刷、2 秒内多入口只刷一次、
        // 过了窗口再进必刷（旧码剩多久都不看，防扫到过期码）
        expect(shouldRefreshCompanionPairingOnEntry(
                   lastEntryRefreshAt: nil, now: t0),
               "首次进 App 扫码区刷新同步码")
        expect(!shouldRefreshCompanionPairingOnEntry(
                   lastEntryRefreshAt: t0,
                   now: t0.addingTimeInterval(0.5)),
               "一次跳转多入口触发只刷一次")
        expect(!shouldRefreshCompanionPairingOnEntry(
                   lastEntryRefreshAt: t0,
                   now: t0.addingTimeInterval(1.99)),
               "2 秒窗口内不连环刷码")
        expect(shouldRefreshCompanionPairingOnEntry(
                   lastEntryRefreshAt: t0,
                   now: t0.addingTimeInterval(2)),
               "满 2 秒再进 App 扫码区换新码")
        expect(shouldRefreshCompanionPairingOnEntry(
                   lastEntryRefreshAt: t0,
                   now: t0.addingTimeInterval(299)),
               "旧码只剩 1 秒时进区必换新码")

        // /v1/pair 请求解析：完整字段、缺省值、数字 code、坏请求
        let full = parseDesktopPairRequest(
            body: Data(#"{"code":"123456","phoneName":"测试手机","phoneHost":"192.168.1.10","phonePort":49322}"#.utf8),
            fallbackHost: "192.168.1.99")
        expectEqual(full, DesktopPairRequest(code: "123456", phoneName: "测试手机",
                                             phoneHost: "192.168.1.10",
                                             phonePort: 49322),
                    "pair 请求完整解析")
        let minimal = parseDesktopPairRequest(body: Data(#"{"code":"123456"}"#.utf8),
                                              fallbackHost: "192.168.1.99")
        expect(minimal?.phoneName == "手机" && minimal?.phoneHost == "192.168.1.99"
               && minimal?.phonePort == 49322, "pair 请求缺省值")
        expectEqual(parseDesktopPairRequest(body: Data(#"{"code":1234}"#.utf8),
                                            fallbackHost: "192.168.1.99")?.code,
                    "001234", "pair 数字 code 补零")
        expectEqual(parseDesktopPairRequest(
            body: Data(#"{"code":"123456","phonePort":99999}"#.utf8),
            fallbackHost: "192.168.1.99")?.phonePort, 49322, "pair 非法端口回退默认")
        expect(parseDesktopPairRequest(body: Data("not json".utf8),
                                       fallbackHost: "192.168.1.99") == nil,
               "pair 坏 JSON 返回 nil")
        expect(parseDesktopPairRequest(body: Data(#"{"phoneName":"x"}"#.utf8),
                                       fallbackHost: "192.168.1.99") == nil,
               "pair 缺 code 返回 nil")
        expect(parseDesktopPairRequest(body: Data(#"{"code":"  "}"#.utf8),
                                       fallbackHost: "192.168.1.99") == nil,
               "pair 空 code 返回 nil")

        // token hex 与成功响应体
        expectEqual(hexToken(bytes: [0, 15, 255, 171]), "000fffab", "token hex 编码")
        expectEqual(hexToken(bytes: [UInt8](repeating: 0xAB, count: 32)).count, 64,
                    "token 32 字节 64 位 hex")
        let successObj = (try? JSONSerialization.jsonObject(
            with: desktopPairSuccessBody(token: "abc", desktopName: "MacBook")))
            as? [String: Any]
        expect(successObj?["token"] as? String == "abc"
               && successObj?["desktopName"] as? String == "MacBook",
               "pair 成功响应体字段")
    }

    static func testMirrorBarAndMisc() {
        expectEqual(mirrorBarKeyActions.count, 6, "底部栏按键类 6 个按钮")
        expectEqual(mirrorBarKeyActions.map { $0.label },
                    ["返回", "主页", "多任务", "音量+", "音量−", "电源"],
                    "前三底部导航三键、后三侧边工具栏")
        expectEqual(mirrorBarKeyActions.map { $0.keyCode },
                    [4, 3, 187, 24, 25, 26], "底部栏 keyevent 码")
        expectEqual(mirrorBarKeyActions.map { $0.shortcut },
                    ["⌘1", "⌘2", "⌘3", "⌘↑", "⌘↓", "⌘0"], "底部栏快捷键文案")
        expectEqual(mirrorWindowTitle(model: "Pixel_8", serial: "S1"),
                    "手机投屏 · Pixel_8", "投屏窗口标题带型号")
        expectEqual(mirrorWindowTitle(model: "", serial: "S1"),
                    "手机投屏 · S1", "投屏窗口标题无型号用 serial")
        let titled = twinLinkMirrorArgs(
            serial: "S1", quality: "均衡", stayAwake: true, screenOff: false,
            clipboardSync: true, recordPath: nil,
            windowTitle: mirrorWindowTitle(model: "Pixel_8", serial: "S1"))
        expect(titled.contains("手机投屏 · Pixel_8"), "mirrorArgs 自定义窗口标题")
        expectEqual(clipboardTextKind("https://example.com/a"), "url", "链接判定 https")
        expectEqual(clipboardTextKind("  http://192.168.1.1 "), "url", "链接判定带空格")
        expectEqual(clipboardTextKind("验证码 123456"), "text", "普通文字判定")
        expectEqual(latencyText(ms: 23), "延迟约 23ms", "延迟文案")
        expectEqual(latencyText(ms: nil), "延迟 —", "延迟未知文案")
        expectEqual(parsePingMs("64 bytes from x: icmp_seq=0 time=12.6 ms"), 13,
                    "ping 延迟解析")
        expectEqual(parsePingMs("no time here"), nil, "ping 无延迟返回 nil")
    }

    static func testScanMergeAndHotspot() {
        // 同一台手机：发现地址 == serial 主机部分，合并成一行两通道都亮
        let merged = mergeScanRows(
            discovered: [ScanDiscoveredInput(name: "老板的手机", host: "192.168.1.10")],
            adb: [ScanAdbInput(serial: "192.168.1.10:37123", model: "Demo_Phone")],
            pairedHosts: ["192.168.1.10"])
        expectEqual(merged.count, 1, "扫描合并同一台只一行")
        expect(merged[0].mirrorOn && merged[0].syncSeen && merged[0].paired,
               "扫描合并两通道状态")
        expectEqual(merged[0].name, "老板的手机", "扫描合并用发现名")
        // 名字对上（USB serial 无 IP）：归一化互含也合并
        let byName = mergeScanRows(
            discovered: [ScanDiscoveredInput(name: "Pixel 8", host: "192.168.1.11")],
            adb: [ScanAdbInput(serial: "R5CX123ABC", model: "Pixel_8")],
            pairedHosts: [])
        expectEqual(byName.count, 1, "扫描合并按名字对上 USB 设备")
        expect(byName[0].mirrorOn && byName[0].syncSeen && !byName[0].paired,
               "扫描合并 USB 两通道")
        // 只有发现、只有 adb：各一行，状态分开
        let separate = mergeScanRows(
            discovered: [ScanDiscoveredInput(name: "新手机", host: "192.168.1.12")],
            adb: [ScanAdbInput(serial: "192.168.1.13:5555", model: "Old")],
            pairedHosts: [])
        expectEqual(separate.count, 2, "扫描合并不同手机两行")
        expect(separate[0].mirrorOn && !separate[0].syncSeen, "adb 行同步未亮")
        expect(!separate[1].mirrorOn && separate[1].syncSeen, "发现行投屏未亮")
        expectEqual(mergeScanRows(discovered: [], adb: [], pairedHosts: []).count,
                    0, "扫描合并空输入")
        expectEqual(serialHostPart("192.168.1.10:37123"), "192.168.1.10",
                    "serial 主机部分")
        expectEqual(serialHostPart("adb-abc._adb-tls-connect._tcp"), "",
                    "mDNS serial 无主机部分")

        // 热点码解析（含转义、开放网络、非热点码）
        let wifi = parseWifiQRCode("WIFI:T:WPA;S:TwinLink-热点;P:abc12345;;")
        expect(wifi?.ssid == "TwinLink-热点" && wifi?.password == "abc12345",
               "热点码解析")
        let escaped = parseWifiQRCode("WIFI:T:WPA;S:My\\;Net;P:p\\:w;;")
        expect(escaped?.ssid == "My;Net" && escaped?.password == "p:w",
               "热点码转义解析")
        let open = parseWifiQRCode("WIFI:T:nopass;S:OpenNet;;")
        expect(open?.ssid == "OpenNet" && open?.password == "", "开放热点码")
        expect(parseWifiQRCode("https://example.com") == nil, "非热点码返回 nil")
        expect(parseWifiQRCode("WIFI:T:WPA;P:onlypass;;") == nil, "热点码缺名返回 nil")
    }

    static func testSendKindAndProxyConfig() {
        expectEqual(sendKind(forText: "https://example.com/a?b=1"), .link,
                    "发送判断链接")
        expectEqual(sendKind(forText: "验证码 123456"), .text, "发送判断文字")
        expectEqual(sendKind(forText: "看这个 https://example.com 好"), .text,
                    "发送判断带链接的句子进剪贴板")
        expectEqual(sendKind(forText: "WIFI:T:WPA;S:Net;P:pw;;"), .wifiCode,
                    "发送判断热点码")
        expect(isImageFileName("IMG_1.JPG") && isImageFileName("a.png")
               && !isImageFileName("a.pdf") && !isImageFileName("noext"),
               "发送判断图片扩展名")

        // 代理配置默认关、绕过含局域网与热点段
        let def = ProxyConfig()
        expect(!def.enabled && !def.isUsable && def.problem == nil, "代理默认关")
        expect(shouldBypassProxy(host: "192.168.43.1", bypass: def.bypass),
               "热点网段默认直连")
        expect(shouldBypassProxy(host: "192.168.1.10", bypass: def.bypass),
               "局域网默认直连")
        expect(shouldBypassProxy(host: "phone.local", bypass: def.bypass),
               "*.local 直连")
        expect(shouldBypassProxy(host: "localhost", bypass: def.bypass),
               "localhost 直连")
        expect(!shouldBypassProxy(host: "example.com", bypass: def.bypass),
               "外网不绕过")
        expect(bypassRuleMatches(rule: "<local>", host: "myhost")
               && !bypassRuleMatches(rule: "<local>", host: "a.b.com"),
               "<local> 只匹配无点主机名")
        expect(bypassRuleMatches(rule: "10.0.0.0/8", host: "10.20.30.40")
               && !bypassRuleMatches(rule: "10.0.0.0/8", host: "11.0.0.1"),
               "CIDR 匹配")
        // 配置校验与往返（密码不在结构里，落盘无密码字段）
        var cfg = ProxyConfig()
        cfg.enabled = true
        expect(cfg.problem != nil && !cfg.isUsable, "代理开着没填地址不可用")
        cfg.host = "127.0.0.1"; cfg.port = 7897; cfg.type = "socks5"
        cfg.username = "u"
        expect(cfg.isUsable, "代理填好可用")
        let round = ProxyConfig.from(jsonData: cfg.jsonData())
        expectEqual(round, cfg, "代理配置 JSON 往返")
        expect(!String(data: cfg.jsonData(), encoding: .utf8)!
            .contains("password"), "代理落盘不含密码字段")
        var bad = cfg; bad.host = "http://127.0.0.1"
        expect(bad.problem != nil, "代理地址带 scheme 报错")
        // 暂存队列结构往返
        let pending = PendingSend(id: "1", kind: "link",
                                  payload: "https://example.com",
                                  label: "链接", queuedAt: 1)
        let data = try! JSONEncoder().encode([pending])
        expectEqual(try! JSONDecoder().decode([PendingSend].self, from: data),
                    [pending], "暂存发送 JSON 往返")
    }

    static func testNavChannelMirrorBar() {
        // 五类任务导航与首次落点
        expectEqual(TaskTab.allCases.map { $0.title },
                    ["连接", "投屏", "发送", "同步", "设置"], "五类任务导航")
        expectEqual(initialTaskTab(hasOnboarded: false, mirrorConnected: true,
                                   syncPaired: true), .connection,
                    "首次打开落连接页")
        expectEqual(initialTaskTab(hasOnboarded: true, mirrorConnected: true,
                                   syncPaired: false), .mirror,
                    "投屏已连落投屏页")
        expectEqual(initialTaskTab(hasOnboarded: true, mirrorConnected: false,
                                   syncPaired: true), .send,
                    "只有同步落发送页")
        expectEqual(initialTaskTab(hasOnboarded: true, mirrorConnected: false,
                                   syncPaired: false), .connection,
                    "都没连落连接页")
        // 双通道状态：缺哪个补哪个，配对没响应不冒充已连接
        let both = makeChannelState(mirrorConnected: true, connType: "Wi-Fi",
                                    unauthorized: false, syncPaired: true,
                                    syncReachable: true)
        expect(both.mirrorDetail == "已连接" && both.syncDetail == "已连接",
               "双通状态文案已连接")
        expect(both.mirrorOn && both.syncOn && both.mirrorFixTitle == nil
               && both.syncFixTitle == nil && both.syncFixHint == nil,
               "双通道都通无补法")
        let noMirror = makeChannelState(mirrorConnected: false, connType: "",
                                        unauthorized: false, syncPaired: true,
                                        syncReachable: true)
        expectEqual(noMirror.mirrorFixTitle, "补投屏", "缺投屏补投屏")
        let noSync = makeChannelState(mirrorConnected: true, connType: "USB",
                                      unauthorized: false, syncPaired: false,
                                      syncReachable: nil)
        expectEqual(noSync.syncFixTitle, "补同步", "缺同步补同步")
        expectEqual(noSync.syncFixHint, syncFixHintText,
                    "没配对出补同步提示")
        expect(syncFixHintText.contains("需手机 App 扫码连接"),
               "补同步提示写清需手机 App 扫码连接")
        let deadSync = makeChannelState(mirrorConnected: true, connType: "Wi-Fi",
                                        unauthorized: false, syncPaired: true,
                                        syncReachable: false)
        expect(!deadSync.syncOn && deadSync.syncDetail == "未连接"
               && deadSync.syncFixTitle == "重新连接"
               && deadSync.syncFixHint == nil,
               "同步未连接走重新连接不出扫码提示")
        let checking = makeChannelState(mirrorConnected: false, connType: "",
                                        unauthorized: true, syncPaired: true,
                                        syncReachable: nil)
        expect(checking.mirrorDetail == "待授权"
               && checking.syncDetail == "检查中", "待授权/检查中文案")
        // 一体控制双窄面板（第五批）：底栏贴窗口底边外、侧栏贴
        // 右缘外，绝不覆盖投屏窗口本体（旧整窗面板吃点击/拖动）
        let screen = CGRect(x: 0, y: 0, width: 1440, height: 900)
        let win = CGRect(x: 559, y: 111, width: 321, height: 743)
        let layout = mirrorBarLayout(windowFrame: win, collapsed: false,
                                     screenFrame: screen)
        expectEqual(layout.bottomFrame,
                    CGRect(x: 559, y: 77, width: 365, height: 34),
                    "底栏在窗口下方外（含侧栏角部）")
        expectEqual(layout.sideFrame,
                    CGRect(x: 880, y: 111, width: 44, height: 743),
                    "侧栏在窗口右缘外")
        expect(layout.sideOutside && layout.bottomBelow
               && layout.bottomHeight == 34 && layout.sideWidth == 44,
               "底栏在下、侧栏在右、简约小尺寸")
        expect(!layout.bottomFrame.intersects(win)
               && !(layout.sideFrame?.intersects(win) ?? true),
               "控制条不覆盖投屏窗口本体")
        expect(!mirrorBarCoversWindowCenter(layout: layout),
               "窗口中心不被控制条盖住（点击直达手机）")
        // 折叠：侧栏消失、底栏收成细栏
        let folded = mirrorBarLayout(windowFrame: win, collapsed: true,
                                     screenFrame: screen)
        expectEqual(folded.bottomFrame,
                    CGRect(x: 559, y: 91, width: 321, height: 20),
                    "折叠只剩底部细栏")
        expect(folded.sideFrame == nil && folded.sideWidth == 0
               && folded.bottomHeight == 20, "折叠尺寸")
        expect(!mirrorBarCoversWindowCenter(layout: folded),
               "折叠时窗口中心不被盖")
        // 右侧空间不够：侧栏只压窗口右缘内侧一条
        let rightWin = CGRect(x: 1100, y: 111, width: 321, height: 743)
        let rightLayout = mirrorBarLayout(windowFrame: rightWin,
                                          collapsed: false,
                                          screenFrame: screen)
        expect(!rightLayout.sideOutside
               && rightLayout.sideFrame?.minX == 1100 + 321 - 44
               && rightLayout.bottomFrame.width == 321,
               "贴右缘侧栏压内侧边缘条")
        expect(!mirrorBarCoversWindowCenter(layout: rightLayout),
               "贴边时窗口中心仍不被盖")
        // 全屏：底栏与侧栏只压内侧边缘条，中心画面不盖
        let full = CGRect(x: 0, y: 0, width: 1440, height: 900)
        let fullLayout = mirrorBarLayout(windowFrame: full,
                                         collapsed: false,
                                         screenFrame: screen)
        expect(!fullLayout.sideOutside && !fullLayout.bottomBelow
               && fullLayout.bottomFrame.height == 34
               && fullLayout.sideFrame?.width == 44,
               "全屏底栏侧栏只压边缘条")
        expect(!mirrorBarCoversWindowCenter(layout: fullLayout),
               "全屏窗口中心不被盖")
        // 新手引导三步（弹窗，不挂同步页）
        expectEqual(onboardingSteps.count, 3, "新手引导三步")
        expect(onboardingSteps[0].body.contains("需手机 App 扫码连接"),
               "引导第一步写清同步需 App 扫码")
        expect(onboardingSteps[1].body.contains("侧边工具栏"),
               "引导第二步讲底部导航与侧边栏")
    }

    static func testBatch3HumanError() {
        let cases: [(String, HumanErrorContext, String)] = [
            ("error: protocol fault (couldn't read status message)", .pair,
             "刷新二维码"),
            ("failed to connect to '192.168.1.115:38183': No route to host",
             .connect, "本地网络"),
            ("Connection refused", .connect, "没开对应的服务"),
            ("The request timed out.", .sync, "等太久"),
            ("device unauthorized", .connect, "允许 USB 调试"),
            ("error: device offline", .mirror, "掉线"),
            ("No space left on device", .transfer, "空间不够"),
            ("Failure [INSTALL_FAILED_VERSION_DOWNGRADE]", .install,
             "更新的版本"),
            ("Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE]", .install, "签名"),
            ("rm: /sdcard/x: No such file or directory", .file, "不在了"),
            ("Permission denied", .file, "没权限"),
            ("Address already in use", .receiver, "端口被"),
            ("HTTP 401", .sync, "重新配对"),
            ("HTTP 413", .transfer, "太大了"),
            ("something totally unknown exploded", .generic, "下一步"),
            ("", .pair, "配对没成功"),
        ]
        for (raw, context, needle) in cases {
            let text = humanErrorText(raw, context: context)
            expect(text.contains(needle) && text.contains("下一步"),
                   "人话错误 \(raw.prefix(24))")
            // 不透传英文原文（长英文片段不得出现在提示里）
            expect(!text.contains("protocol fault")
                   && !text.contains("No route to host")
                   && !text.contains("INSTALL_FAILED")
                   && !text.contains("exploded"),
                   "不透传英文 \(raw.prefix(24))")
        }
        // 已是人话中文原样保留
        expectEqual(humanErrorText("没扫到热点，确认手机热点开着", context: .hotspot),
                    "没扫到热点，确认手机热点开着", "人话中文原样保留")
    }

    static func testBatch3MultiDevice() {
        // 多开上限与降档
        expect(canStartMirror(mirroringCount: 3, alreadyMirroring: false),
               "3 台还能开第 4 台")
        expect(!canStartMirror(mirroringCount: 4, alreadyMirroring: false),
               "4 台开满不能再开")
        expect(canStartMirror(mirroringCount: 4, alreadyMirroring: true),
               "已开的台重启不受上限影响")
        expectEqual(effectiveMirrorQuality(base: "清晰", totalCount: 1),
                    "清晰", "1 台不降档")
        expectEqual(effectiveMirrorQuality(base: "清晰", totalCount: 2),
                    "均衡", "2 台降一档")
        expectEqual(effectiveMirrorQuality(base: "均衡", totalCount: 2),
                    "流畅", "2 台均衡降流畅")
        expectEqual(effectiveMirrorQuality(base: "清晰", totalCount: 3),
                    "流畅", "3 台用流畅")
        expectEqual(effectiveMirrorQuality(base: "流畅", totalCount: 4),
                    "流畅", "流畅不再降")
        // 设备列表合并：adb+配对+发现同一台只一行，投屏中置顶，当前高亮
        let rows = mergeDeviceRows(
            adb: [DeviceAdbInput(serial: "192.168.1.115:38183",
                                 model: "vivo_Y500", battery: 82),
                  DeviceAdbInput(serial: "192.168.1.120:40211",
                                 model: "Pixel_8", battery: 47)],
            paired: [DevicePairedInput(host: "192.168.1.115", name: "vivo Y500"),
                     DevicePairedInput(host: "192.168.1.130", name: "备用机")],
            discovered: [ScanDiscoveredInput(name: "Pixel 8",
                                             host: "192.168.1.120")],
            mirroringSerials: ["192.168.1.120:40211"],
            currentSerial: "192.168.1.115:38183",
            currentHost: "192.168.1.115",
            syncReachableByHost: ["192.168.1.115": true,
                                  "192.168.1.130": false])
        expectEqual(rows.count, 3, "多设备合并三台三行")
        expect(rows[0].isMirroring && rows[0].name == "Pixel 8",
               "投屏中置顶")
        let current = rows.first(where: { $0.isCurrent })
        expect(current?.name == "vivo Y500" && current?.mirrorOn == true
               && current?.syncPaired == true
               && current?.syncReachable == true
               && current?.battery == 82, "当前台双通道与电量")
        let spare = rows.first(where: { $0.name == "备用机" })
        expect(spare?.mirrorOn == false && spare?.syncPaired == true
               && spare?.syncReachable == false
               && spare?.battery == nil, "只有同步的台状态分开")
        // 当前 serial 不在列表时按 host 判当前
        let byHost = mergeDeviceRows(
            adb: [], paired: [DevicePairedInput(host: "10.0.0.5", name: "A")],
            discovered: [], mirroringSerials: [],
            currentSerial: "gone", currentHost: "10.0.0.5",
            syncReachableByHost: [:])
        expect(byHost.first?.isCurrent == true, "按 host 判当前台")
        expectEqual(mergeDeviceRows(adb: [], paired: [], discovered: [],
                                    mirroringSerials: [], currentSerial: "",
                                    currentHost: "",
                                    syncReachableByHost: [:]).count,
                    0, "空设备列表")
    }

    /// adb 双通道去重：扫码后 mDNS + IP:port 同一台只一行，
    /// 两台真同型号不能误合并。
    static func testAdbDedupe() {
        let mdns = "adb-V2506AHW1234-x7k2p9._adb-tls-connect._tcp"
        let ip = "192.168.1.115:38183"
        // 标识提取与形态
        expectEqual(mdnsHardwareID(mdns), "V2506AHW1234-x7k2p9",
                    "mDNS 中段硬件标识")
        expectEqual(mdnsHardwareID(ip), nil, "IP serial 无硬件标识")
        expectEqual(adbSerialKind(mdns), .mdns, "mDNS 形态判定")
        expectEqual(adbSerialKind(ip), .ipPort, "IP:port 形态判定")
        expectEqual(adbSerialKind("V2506AHW1234"), .bare, "裸 serial 形态判定")

        // 真机场景：两条 V2506A，型号+电量相同（弱信号）并成一行，
        // 主 serial 选 IP:port（host 已知、不依赖 mDNS 解析），
        // mDNS 留作别名；投屏开在 mDNS 上、当前 serial 是 mDNS，
        // 都算这台命中；同步配对/发现按 host 并进来。
        let rows = mergeDeviceRows(
            adb: [DeviceAdbInput(serial: mdns, model: "V2506A", battery: 82),
                  DeviceAdbInput(serial: ip, model: "V2506A", battery: 82)],
            paired: [DevicePairedInput(host: "192.168.1.115", name: "V2506A")],
            discovered: [ScanDiscoveredInput(name: "V2506A",
                                             host: "192.168.1.115")],
            mirroringSerials: [mdns],
            currentSerial: mdns,
            currentHost: "",
            syncReachableByHost: ["192.168.1.115": true])
        expectEqual(rows.count, 1, "双通道 V2506A 只一行")
        expectEqual(rows[0].serial, ip, "主 serial 选 IP:port")
        expectEqual(rows[0].serials, [ip, mdns], "别名保留两条通道")
        expectEqual(rows[0].host, "192.168.1.115", "合并行 host 取 IP 通道")
        expect(rows[0].mirrorOn && rows[0].syncPaired && rows[0].syncSeen
               && rows[0].syncReachable == true && rows[0].battery == 82,
               "双通道状态合并")
        expect(rows[0].isMirroring, "投屏开在 mDNS 别名上算投屏中")
        expect(rows[0].isCurrent, "当前 serial 是 mDNS 别名算当前台")
        expect(rows[0].matchesSerial(mdns) && rows[0].matchesSerial(ip)
               && !rows[0].matchesSerial("192.168.1.120:40211"),
               "matchesSerial 认别名不认别台")

        // 扫描列表同样去重
        let scan = mergeScanRows(
            discovered: [ScanDiscoveredInput(name: "V2506A",
                                             host: "192.168.1.115")],
            adb: [ScanAdbInput(serial: mdns, model: "V2506A", battery: 82),
                  ScanAdbInput(serial: ip, model: "V2506A", battery: 82)],
            pairedHosts: ["192.168.1.115"])
        expectEqual(scan.count, 1, "扫描列表双通道只一行")
        expectEqual(scan[0].serial, ip, "扫描行主 serial 选 IP:port")
        expectEqual(scan[0].serials, [ip, mdns], "扫描行别名保留")
        expect(scan[0].mirrorOn && scan[0].syncSeen && scan[0].paired,
               "扫描行双通道状态合并")

        // 型号相同 alone 不够：电量不同 / 电量没查到，都不合并
        let diffBattery = mergeDeviceRows(
            adb: [DeviceAdbInput(serial: mdns, model: "V2506A", battery: 82),
                  DeviceAdbInput(serial: ip, model: "V2506A", battery: 47)],
            paired: [], discovered: [], mirroringSerials: [],
            currentSerial: "", currentHost: "", syncReachableByHost: [:])
        expectEqual(diffBattery.count, 2, "同型号电量不同不合并")
        let noBattery = mergeDeviceRows(
            adb: [DeviceAdbInput(serial: mdns, model: "V2506A", battery: nil),
                  DeviceAdbInput(serial: ip, model: "V2506A", battery: 82)],
            paired: [], discovered: [], mirroringSerials: [],
            currentSerial: "", currentHost: "", syncReachableByHost: [:])
        expectEqual(noBattery.count, 2, "同型号电量未知不合并")

        // 两台真同型号：各自双通道、同型号同电量，配对有歧义，
        // 宁可四行也不误并成两台错的/一台
        let twins = mergeDeviceRows(
            adb: [DeviceAdbInput(serial: mdns, model: "V2506A", battery: 82),
                  DeviceAdbInput(serial: ip, model: "V2506A", battery: 82),
                  DeviceAdbInput(
                    serial: "adb-V2506BHW9876-q3w8e1._adb-tls-connect._tcp",
                    model: "V2506A", battery: 82),
                  DeviceAdbInput(serial: "192.168.1.120:40211",
                                 model: "V2506A", battery: 82)],
            paired: [], discovered: [], mirroringSerials: [],
            currentSerial: "", currentHost: "", syncReachableByHost: [:])
        expectEqual(twins.count, 4, "两台同型号同电量歧义时不误合并")
        // 两台同型号只有 IP 通道（host 不同）：不合并
        let twoIp = dedupeAdbDevices([
            (serial: ip, model: "V2506A", battery: 82),
            (serial: "192.168.1.120:40211", model: "V2506A", battery: 82)])
        expectEqual(twoIp.count, 2, "两台同型号不同 IP 不合并")
        // 两台同型号只有 mDNS（硬件标识不同）：不合并
        let twoMdns = dedupeAdbDevices([
            (serial: mdns, model: "V2506A", battery: 82),
            (serial: "adb-V2506BHW9876-q3w8e1._adb-tls-connect._tcp",
             model: "V2506A", battery: 82)])
        expectEqual(twoMdns.count, 2, "两台同型号不同硬件标识不合并")

        // 强信号：mDNS 硬件标识对上裸 serial（USB），主 serial 选裸的
        let usb = dedupeAdbDevices([
            (serial: mdns, model: "V2506A", battery: 82),
            (serial: "V2506AHW1234", model: "V2506A", battery: 81)])
        expectEqual(usb.count, 1, "mDNS 标识对上 USB serial 合并")
        expectEqual(usb[0].serial, "V2506AHW1234", "主 serial 优先 USB")
        expectEqual(usb[0].battery, 81, "电量取主 serial 的")
        // 强信号：同 host 不同端口（无线调试端口变了）合并
        let report = dedupeAdbDevices([
            (serial: "192.168.1.115:38183", model: "V2506A", battery: 82),
            (serial: "192.168.1.115:40211", model: "V2506A", battery: 82)])
        expectEqual(report.count, 1, "同 IP host 不同端口合并")
        // 强信号：同硬件标识不同随机后缀的两条 mDNS 合并
        let remdns = dedupeAdbDevices([
            (serial: mdns, model: "V2506A", battery: 82),
            (serial: "adb-V2506AHW1234-z9y8x7._adb-tls-connect._tcp",
             model: "V2506A", battery: 82)])
        expectEqual(remdns.count, 1, "同硬件标识两条 mDNS 合并")
        // 强信号：serial 完全重复只留一条
        let dup = dedupeAdbDevices([
            (serial: ip, model: "V2506A", battery: 82),
            (serial: ip, model: "V2506A", battery: 82)])
        expectEqual(dup.count, 1, "重复 serial 只留一条")
        expectEqual(dedupeAdbDevices([]).count, 0, "空清单去重为空")
        // 2027-01-01 真机回归：同一台三条通道——IP:port + 两条
        // mDNS（一条带 Bonjour 冲突后缀「 (2)」），必须只一行；
        // 后缀不是硬件标识，弱信号歧义按组数不按条目数。
        let mdns2 = "adb-V2506AHW1234-x7k2p9 (2)._adb-tls-connect._tcp"
        expectEqual(mdnsHardwareID(mdns2), "V2506AHW1234-x7k2p9",
                    "mDNS (2) 后缀剥掉后硬件标识一致")
        let triple = dedupeAdbDevices([
            (serial: ip, model: "V2506A", battery: 82),
            (serial: mdns2, model: "V2506A", battery: 82),
            (serial: mdns, model: "V2506A", battery: 82)])
        expectEqual(triple.count, 1, "三条通道同一台只一行")
        expectEqual(triple[0].serial, ip, "三条通道主 serial 选 IP:port")
        expectEqual(triple[0].serials.count, 3, "三条通道别名全保留")

        // 第五批：已连接时同名未连接发现行是旧广播残留，隐藏只
        // 显示一台（老板真机双 V2506A）；不按名字偷并同步状态
        let nameSteal = mergeDeviceRows(
            adb: [DeviceAdbInput(serial: ip, model: "V2506A", battery: 82)],
            paired: [],
            discovered: [ScanDiscoveredInput(name: "V2506A",
                                             host: "192.168.1.120")],
            mirroringSerials: [], currentSerial: "", currentHost: "",
            syncReachableByHost: [:])
        expectEqual(nameSteal.count, 1, "已连接时隐藏同名未连接残留")
        expect(nameSteal[0].mirrorOn && !nameSteal[0].syncSeen,
               "残留行同步状态不偷并到已连接行")
        // host 精确对上优先于名字：配对名像 B 台、host 是 A 台，并到 A
        let hostFirst = mergeDeviceRows(
            adb: [DeviceAdbInput(serial: ip, model: "ModelA", battery: 82),
                  DeviceAdbInput(serial: "USB123456", model: "ModelB",
                                 battery: 47)],
            paired: [DevicePairedInput(host: "192.168.1.115", name: "ModelB")],
            discovered: [], mirroringSerials: [], currentSerial: "",
            currentHost: "", syncReachableByHost: [:])
        expectEqual(hostFirst.count, 2, "host 优先合并后仍两台")
        expect(hostFirst.first(where: { $0.serial == ip })?.syncPaired == true
               && hostFirst.first(where: { $0.serial == "USB123456" })?
                   .syncPaired == false,
               "配对按 host 并到 A 台不按名字并到 B 台")
    }

    /// 手机 App 自动检测：pm 解析 / 提示去重键 / 动作判定。
    static func testCompanionCheck() {
        expect(companionPackageInstalled(
            fromPmList: "package:com.twinlink.companion\n"),
               "pm 输出有包名算已装")
        expect(!companionPackageInstalled(fromPmList: ""),
               "pm 空输出算没装")
        expect(!companionPackageInstalled(
            fromPmList: "package:com.twinlink.companion2\n"),
               "pm 相似包名不算已装")
        expect(!companionPackageInstalled(
            fromPmList: "adb: device offline"),
               "pm 报错文本不算已装")
        // 双通道同台：mDNS 键与 IP host 键都出，任一命中算提示过
        let keys = companionPromptKeys(
            serials: ["192.168.1.115:38183",
                      "adb-EXAMPLE123456-bKDmiO._adb-tls-connect._tcp"],
            host: "192.168.1.115")
        expect(keys.contains("host:192.168.1.115")
               && keys.contains("hw:EXAMPLE123456")
               && keys.contains("hw:EXAMPLE123456-bKDmiO"),
               "提示键含 host 与硬件标识")
        expectEqual(companionPromptKeys(serials: ["USB123456"], host: ""),
                    ["serial:USB123456"], "USB 提示键用 serial")
        // 动作判定：没装弹安装、已装引导补同步、其余不打扰
        expectEqual(companionCheckAction(installed: false, syncPaired: false,
                                         alreadyPrompted: false),
                    .promptInstall, "没装弹一键安装提示")
        expectEqual(companionCheckAction(installed: true, syncPaired: false,
                                         alreadyPrompted: false),
                    .guideSync, "已装未配同步引导补同步")
        expectEqual(companionCheckAction(installed: false, syncPaired: true,
                                         alreadyPrompted: false),
                    .none, "同步已配不打扰")
        expectEqual(companionCheckAction(installed: false, syncPaired: false,
                                         alreadyPrompted: true),
                    .none, "提示过不重复弹")
        expectEqual(companionCheckAction(installed: nil, syncPaired: false,
                                         alreadyPrompted: false),
                    .none, "没查到结果不弹")
    }

    /// TUN 挡路 vs 本地网络权限挡路区分 + 直连规则文本 + 探针解析。
    static func testTunBlockDiagnosis() {
        let tunProbe = TunProbe(tunInterfaces: ["utun3"], lanRouteViaTun: true,
                                lanRouteInterface: "utun3",
                                defaultRouteViaTun: true)
        func input(_ probe: TunProbe?, connected: Bool = false,
                   mdns: Bool? = false, bypass: Bool? = true)
            -> TunDiagnosisInput {
            TunDiagnosisInput(probe: probe, deviceConnected: connected,
                              mdnsSeesPhone: mdns, bypassComplete: bypass)
        }
        // 局域网路由走虚拟网卡 = 确定 TUN 挡路
        expectEqual(classifyTunBlock(input(tunProbe)), .tun, "TUN 实锤判定")
        let tunText = tunDiagnosisText(verdict: .tun, input: input(tunProbe))
        expect(!tunText.ok && tunText.text.contains("代理 TUN 挡路")
               && tunText.text.contains("不用关 TUN")
               && tunText.text.contains("复制 Clash 规则")
               && tunText.text.contains("重新检测"), "TUN 文案给下一步")
        // 能发现却连不上 + 绕过齐全 = 很像 TUN
        var unknownRoute = tunProbe
        unknownRoute.lanRouteViaTun = nil
        unknownRoute.lanRouteInterface = nil
        expectEqual(classifyTunBlock(input(unknownRoute, mdns: true)),
                    .tunLikely, "tunLikely 判定")
        // 没 TUN 却发现不了 = 本地网络权限
        let noTun = TunProbe(tunInterfaces: [], lanRouteViaTun: false,
                             lanRouteInterface: "en0",
                             defaultRouteViaTun: false)
        expectEqual(classifyTunBlock(input(noTun)), .localPermission,
                    "权限挡路判定")
        expect(tunDiagnosisText(verdict: .localPermission, input: input(noTun))
                .text.contains("隐私与安全性 > 本地网络"), "权限文案给入口")
        // TUN 开着但局域网走物理网卡 = 权限挡路，不误判
        var physical = tunProbe
        physical.lanRouteViaTun = false
        physical.lanRouteInterface = "en0"
        expectEqual(classifyTunBlock(input(physical)), .localPermission,
                    "TUN 不绕局域网不误判")
        // 路由未知又发现不了 = either，先授权再加规则
        expectEqual(classifyTunBlock(input(unknownRoute)), .either, "either 判定")
        // 已连通 ok；探针缺失 unknown
        expectEqual(classifyTunBlock(input(tunProbe, connected: true)), .ok,
                    "已连通 ok")
        expectEqual(classifyTunBlock(input(nil)), .unknown, "探针缺失 unknown")

        // 规则文本
        expect(CLASH_LAN_RULES.hasPrefix("rules:\n"), "Clash 规则头")
        expect(CLASH_LAN_RULES.contains("- IP-CIDR,192.168.0.0/16,DIRECT,no-resolve"),
               "Clash 私网段")
        expect(CLASH_LAN_RULES.contains("DOMAIN-SUFFIX,local,DIRECT"),
               "Clash *.local")
        expect(SURGE_LAN_RULES.hasPrefix("[Rule]\n"), "Surge 规则头")
        expect(GENERIC_LAN_RULES.split(separator: "\n").contains("*.local"),
               "通用版 *.local")
        expectEqual(LAN_RULE_FORMATS.count, 3, "三种规则格式")
        let steps = TUN_GUIDE_STEPS.joined(separator: "\n")
        expect(steps.contains("最前面") && steps.contains("重载")
               && steps.contains("重新检测") && steps.contains("扫到手机"),
               "小白步骤齐全")

        // 探针解析：ifconfig（含 utun 点对点写法）/ 探针目标 / route get
        let sample = """
        lo0: flags=8049<UP,LOOPBACK,RUNNING,MULTICAST> mtu 16384
        \tinet 127.0.0.1 netmask 0xff000000
        en0: flags=8863<UP,BROADCAST,SMART,RUNNING,SIMPLEX,MULTICAST> mtu 1500
        \tinet 192.168.1.5 netmask 0xffffff00 broadcast 192.168.1.255
        utun3: flags=8051<UP,POINTOPOINT,RUNNING,MULTICAST> mtu 9000
        \tinet 198.18.0.1 --> 198.18.0.1 netmask 0xfffffffc
        """
        let interfaces = parseIfconfig(sample)
        expectEqual(interfaces.map { $0.name }, ["lo0", "en0", "utun3"],
                    "ifconfig 网卡列表")
        expectEqual(interfaces[1].netmask, "255.255.255.0", "掩码换算")
        expectEqual(interfaces[2].ipv4, "198.18.0.1", "utun 点对点 inet 解析")
        expect(isTunInterfaceName("utun3") && !isTunInterfaceName("en0"),
               "虚拟网卡名判定")
        expectEqual(lanProbeTarget(interfaces: interfaces), "192.168.1.1",
                    "局域网探针目标")
        expectEqual(parseRouteGetInterface("   route to: 192.168.1.1\n  interface: utun3\n"),
                    "utun3", "route get 出口解析")
        expect(parseRouteGetInterface("no interface here") == nil,
               "route get 查不到 nil")
        // no route 人话指向诊断区分，不再让人关 TUN
        let noRoute = humanErrorText("failed to connect: No route to host",
                                     context: .connect)
        expect(noRoute.contains("开始诊断") && noRoute.contains("不用关 TUN"),
               "no route 人话指向诊断")
    }

    /// 第五批真机修复：双 V2506A 残留隐藏 / 底部三键样式 /
    /// 传图完整性校验。
    static func testBatch5Fixes() {
        // 老板真机场景：一台已连接（投屏●同步●电量42），另一条
        // 同名未连接旧广播（电量—）-> 只显示一台
        let boss = mergeDeviceRows(
            adb: [DeviceAdbInput(serial: "192.168.1.115:38183",
                                 model: "V2506A", battery: 42)],
            paired: [DevicePairedInput(host: "192.168.1.115",
                                       name: "V2506A")],
            discovered: [ScanDiscoveredInput(name: "V2506A",
                                             host: "192.168.1.115"),
                         ScanDiscoveredInput(name: "V2506A",
                                             host: "192.168.5.199")],
            mirroringSerials: ["192.168.1.115:38183"],
            currentSerial: "192.168.1.115:38183", currentHost: "",
            syncReachableByHost: ["192.168.1.115": true])
        expectEqual(boss.count, 1, "双 V2506A 只显示已连接一台")
        expect(boss[0].mirrorOn && boss[0].syncPaired
               && boss[0].battery == 42, "已连接行状态完整")
        // 旧配对残留（同名、旧 host、探活失败）同样隐藏
        let stalePair = mergeDeviceRows(
            adb: [DeviceAdbInput(serial: "192.168.1.115:38183",
                                 model: "V2506A", battery: 42)],
            paired: [DevicePairedInput(host: "192.168.1.115",
                                       name: "V2506A"),
                     DevicePairedInput(host: "192.168.5.199",
                                       name: "V2506A")],
            discovered: [], mirroringSerials: [],
            currentSerial: "", currentHost: "",
            syncReachableByHost: ["192.168.1.115": true,
                                  "192.168.5.199": false])
        expectEqual(stalePair.count, 1, "同名旧配对残留隐藏")
        // 没有已连接行时：同一台多条广播仍只留一条（新旧 IP），
        // 留先发现的那条点连接，确保一台只出现一次
        let noneConnected = mergeDeviceRows(
            adb: [], paired: [],
            discovered: [ScanDiscoveredInput(name: "V2506A",
                                             host: "192.168.1.115"),
                         ScanDiscoveredInput(name: "V2506A",
                                             host: "192.168.5.199")],
            mirroringSerials: [], currentSerial: "", currentHost: "",
            syncReachableByHost: [:])
        expectEqual(noneConnected.count, 1, "未连接时同名多广播只留一条")
        expectEqual(noneConnected[0].host, "192.168.1.115",
                    "多广播留先发现的地址")
        // 同步探活成功的同名行是真在用的另一台，保留
        let syncAlive = mergeDeviceRows(
            adb: [DeviceAdbInput(serial: "192.168.1.115:38183",
                                 model: "V2506A", battery: 42)],
            paired: [DevicePairedInput(host: "192.168.1.120",
                                       name: "V2506A")],
            discovered: [], mirroringSerials: [],
            currentSerial: "", currentHost: "",
            syncReachableByHost: ["192.168.1.120": true])
        expectEqual(syncAlive.count, 2, "同步活着的同名另一台保留")
        // 不同名未连接行不受影响
        let otherName = mergeDeviceRows(
            adb: [DeviceAdbInput(serial: "192.168.1.115:38183",
                                 model: "V2506A", battery: 42)],
            paired: [],
            discovered: [ScanDiscoveredInput(name: "Pixel 8",
                                             host: "192.168.1.120")],
            mirroringSerials: [], currentSerial: "", currentHost: "",
            syncReachableByHost: [:])
        expectEqual(otherName.count, 2, "不同名未连接行保留")
        // 扫描列表同口径
        let scan = mergeScanRows(
            discovered: [ScanDiscoveredInput(name: "V2506A",
                                             host: "192.168.5.199")],
            adb: [ScanAdbInput(serial: "192.168.1.115:38183",
                               model: "V2506A", battery: 42)],
            pairedHosts: [])
        expectEqual(scan.count, 1, "扫描列表隐藏同名旧广播残留")

        // 底部三键：≡ ⌂ ↩ 手机导航样式、顺序与 keycode
        expectEqual(mirrorNavKeys.map { $0.glyph }, ["≡", "⌂", "↩"],
                    "底部三键字形")
        expectEqual(mirrorNavKeys.map { $0.label },
                    ["多任务", "主页", "返回"], "底部三键顺序")
        expectEqual(mirrorNavKeys.map { $0.keyCode }, [187, 3, 4],
                    "底部三键 keycode")
        // 侧边只图标：每个侧边动作都有四端共用语义图标名
        // （Iconoir 为主/Lucide 补位，见 docs/icon-mapping.md）
        for label in ["音量−", "音量+", "电源", "截图",
                      "录屏", "停录屏", "全屏", "粘贴", "停投屏"] {
            expect(mirrorSideIcons[label] != nil,
                   "侧边图标 \(label)")
        }
        expectEqual(mirrorSideIcons["音量+"], "volume-2", "音量+语义名")
        expectEqual(mirrorSideIcons["音量−"], "volume-1", "音量−语义名")
        expectEqual(mirrorSideIcons["电源"], "power", "电源语义名")
        expectEqual(mirrorSideIcons["截图"], "camera", "截图语义名")
        expectEqual(mirrorSideIcons["录屏"], "record", "录屏语义名")
        expectEqual(mirrorSideIcons["停录屏"], "stop-circle",
                    "停录屏语义名")
        expectEqual(mirrorSideIcons["全屏"], "maximize", "全屏语义名")
        expectEqual(mirrorSideIcons["粘贴"], "clipboard", "粘贴语义名")
        expectEqual(mirrorSideIcons["停投屏"], "x", "停投屏语义名")
        expectEqual(mirrorBarKeyActions.map { $0.icon },
                    ["undo", "home", "menu", "volume-2", "volume-1",
                     "power"], "底部/侧边按键语义图标名")
        expectEqual(onboardingSteps.map { $0.icon },
                    ["connect", "mirror", "send"], "引导三步语义图标名")

        // 传图完整性：0 字节/残文件不算成功
        expect(transferSizeMatches(expected: 1661, actual: 1661),
               "大小相等算完整")
        expect(!transferSizeMatches(expected: 1661, actual: 0),
               "0 字节不算完整（1661.jpg 坑）")
        expect(!transferSizeMatches(expected: 1661, actual: 800),
               "残文件不算完整")
        expect(!transferSizeMatches(expected: 0, actual: 0),
               "期望 0 不算完整")
        expect(!transferSizeMatches(expected: 1661, actual: nil),
               "查不到大小不算完整")
        expectEqual(parseRemoteFileSize("1661\n"), 1661,
                    "解析 stat 大小")
        expectEqual(parseRemoteFileSize("stat: No such file"), nil,
                    "stat 报错解析为 nil")
        expect(shouldRetryTransfer(afterAttempt: 1)
               && !shouldRetryTransfer(afterAttempt: 2),
               "失败自动重试一次")
        expect(uploadResponseSizeOK(sentBytes: 1661, responseSize: 1661)
               && !uploadResponseSizeOK(sentBytes: 1661, responseSize: 0)
               && !uploadResponseSizeOK(sentBytes: 0, responseSize: 0)
               && uploadResponseSizeOK(sentBytes: 1661, responseSize: nil),
               "上传响应大小核对")
    }
    /// 发送粘贴分类 / 广播去重键 / 同步已连藏旧广播。
    static func testPasteAndBroadcastDedupe() {
        // 粘贴优先级：文件 > PNG > JPEG > 其他图 > 文字 > 无
        expectEqual(pasteboardSendKind(hasFileURLs: true, hasPNG: true,
                                       hasJPEG: true, hasOtherImage: true,
                                       hasText: true),
                    .files, "复制文件带预览图仍按文件发")
        expectEqual(pasteboardSendKind(hasFileURLs: false, hasPNG: true,
                                       hasJPEG: false, hasOtherImage: true,
                                       hasText: true),
                    .pngImage, "PNG 带链接文字按图发")
        expectEqual(pasteboardSendKind(hasFileURLs: false, hasPNG: false,
                                       hasJPEG: true, hasOtherImage: true,
                                       hasText: false),
                    .jpegImage, "JPEG 原始数据直发")
        expectEqual(pasteboardSendKind(hasFileURLs: false, hasPNG: false,
                                       hasJPEG: false, hasOtherImage: true,
                                       hasText: true),
                    .otherImage, "TIFF 等其他图转 PNG")
        expectEqual(pasteboardSendKind(hasFileURLs: false, hasPNG: false,
                                       hasJPEG: false,
                                       hasOtherImage: false, hasText: true),
                    .text, "纯文字仍走文字通道")
        expectEqual(pasteboardSendKind(hasFileURLs: false, hasPNG: false,
                                       hasJPEG: false,
                                       hasOtherImage: false, hasText: false),
                    .none, "空剪贴板无可发")
        // 广播去重键：冲突后缀剥掉，型号尾数不剥
        expectEqual(deviceBroadcastKey("V2506A (2)"),
                    deviceBroadcastKey("V2506A"), "Bonjour 冲突后缀同键")
        expectEqual(deviceBroadcastKey("V2506A（3）"),
                    deviceBroadcastKey("v2506a"), "全角后缀+大小写同键")
        expectEqual(deviceBroadcastKey("Pixel 8 #2"),
                    deviceBroadcastKey("Pixel 8"), "井号后缀同键")
        expect(deviceBroadcastKey("V2506A")
               != deviceBroadcastKey("V2506B"), "不同型号不同键")
        // 多广播收拢：优先留 host 对得上已知的那条
        let deduped = dedupeDiscoveredInputs(
            [ScanDiscoveredInput(name: "V2506A (2)",
                                 host: "192.168.5.199"),
             ScanDiscoveredInput(name: "V2506A", host: "192.168.1.115"),
             ScanDiscoveredInput(name: "Pixel 8", host: "192.168.1.120")],
            knownHosts: ["192.168.1.115"])
        expectEqual(deduped.count, 2, "同名多广播收拢、异名保留")
        expectEqual(deduped[0].host, "192.168.1.115",
                    "多广播留已知地址那条")
        // 只连同步（没投屏）也算已连接：同名旧广播隐藏
        let syncOnly = mergeDeviceRows(
            adb: [],
            paired: [DevicePairedInput(host: "192.168.1.115",
                                       name: "V2506A")],
            discovered: [ScanDiscoveredInput(name: "V2506A",
                                             host: "192.168.1.115"),
                         ScanDiscoveredInput(name: "V2506A (2)",
                                             host: "192.168.5.199")],
            mirroringSerials: [], currentSerial: "",
            currentHost: "192.168.1.115",
            syncReachableByHost: ["192.168.1.115": true])
        expectEqual(syncOnly.count, 1, "同步已连藏同名旧广播")
        expect(syncOnly[0].syncPaired
               && syncOnly[0].syncReachable == true,
               "保留的是同步已连那台")
        // 扫描列表：已配对同名时藏未配对旧广播
        let scanPaired = mergeScanRows(
            discovered: [ScanDiscoveredInput(name: "V2506A",
                                             host: "192.168.1.115"),
                         ScanDiscoveredInput(name: "V2506A (2)",
                                             host: "192.168.5.199")],
            adb: [], pairedHosts: ["192.168.1.115"])
        expectEqual(scanPaired.count, 1, "扫描列表已配对藏旧广播")
    }

    static func testNativeMirror() {
        let smooth = nativeMirrorParams(quality: "流畅")
        expect(smooth.maxSize == 1024 && smooth.maxFps == 30,
               "流畅档 1024/30fps")
        let balanced = nativeMirrorParams(quality: "均衡")
        expect(balanced.maxSize == 1280 && balanced.bitRate == 6_000_000,
               "均衡档 1280/6M 保流畅")
        let clear = nativeMirrorParams(quality: "清晰")
        expect(clear.maxSize == 1920 && clear.maxFps == 60, "清晰档 1920/60")
        // Annex-B → AVCC：两个 NAL
        let annexB = Data([0,0,0,1, 0x67,0x64,0x20, 0,0,1, 0x68,0xEE])
        let avcc = annexBToAVCC(annexB)
        expectEqual([UInt8](avcc),
                    [0,0,0,3, 0x67,0x64,0x20, 0,0,0,2, 0x68,0xEE],
                    "Annex-B 转 AVCC 长度前缀")
        let cfg = extractSPSPPS(annexB)
        expect(cfg?.sps == Data([0x67,0x64,0x20])
               && cfg?.pps == Data([0x68,0xEE]), "提取 SPS/PPS")
        expect(extractSPSPPS(Data([1,2,3])) == nil, "无 SPS/PPS 返回 nil")
        expect(annexBToAVCC(Data()) == Data(), "空数据不崩")
        // 录屏关键帧判定：IDR(NAL5) 才算，P 帧(NAL1)/SPS/空都不算
        expect(h264PayloadIsKeyframe(Data([0,0,0,1, 0x65,0x88])),
               "IDR 关键帧判定")
        expect(h264PayloadIsKeyframe(
                   Data([0,0,1, 0x67,0x64, 0,0,0,1, 0x65,0x88])),
               "SPS 后跟 IDR 也判定关键帧")
        expect(!h264PayloadIsKeyframe(Data([0,0,0,1, 0x41,0x9A])),
               "P 帧不是关键帧")
        expect(!h264PayloadIsKeyframe(annexB), "SPS/PPS 不是关键帧")
        expect(!h264PayloadIsKeyframe(Data()), "空载荷不是关键帧")
    }
    static func testAutoReconnect() {
        // 退避 5/10/20/30 封顶循环，不放弃
        expectEqual(reconnectBackoffSeconds(attempt: 1), 5, "退避第1轮5秒")
        expectEqual(reconnectBackoffSeconds(attempt: 2), 10, "退避第2轮10秒")
        expectEqual(reconnectBackoffSeconds(attempt: 3), 20, "退避第3轮20秒")
        expectEqual(reconnectBackoffSeconds(attempt: 4), 30, "退避第4轮30秒")
        expectEqual(reconnectBackoffSeconds(attempt: 5), 60, "退避第5轮60秒")
        expectEqual(reconnectBackoffSeconds(attempt: 99), 120, "退避封顶120秒不放弃")
        expectEqual(reconnectBackoffSeconds(attempt: 0), 5, "退避0按第1轮")
        // 候选：mDNS 当前地址优先，旧 lastSerial 兜底，去重
        expectEqual(reconnectCandidates(
            mdnsAddresses: ["192.168.1.115:40553"],
            lastSerial: "192.168.1.115:38183"),
            ["192.168.1.115:40553", "192.168.1.115:38183"],
            "候选 mDNS 当前端口优先于旧端口")
        expectEqual(reconnectCandidates(
            mdnsAddresses: ["192.168.1.115:40553", "192.168.1.115:40553"],
            lastSerial: "192.168.1.115:40553"),
            ["192.168.1.115:40553"], "候选去重")
        expectEqual(reconnectCandidates(mdnsAddresses: [],
                                        lastSerial: "192.168.1.115:38183"),
            ["192.168.1.115:38183"], "无 mDNS 时旧地址兜底")
        expectEqual(reconnectCandidates(
            mdnsAddresses: ["192.168.1.115:40553"],
            lastSerial: "adb-x._adb-tls-connect._tcp"),
            ["192.168.1.115:40553"], "mDNS 名 lastSerial 不拿来 connect（会挂死）")
        expectEqual(reconnectCandidates(mdnsAddresses: [], lastSerial: nil),
                    [], "无历史无候选")
        expectEqual(reconnectCandidates(mdnsAddresses: [], lastSerial: "R5CX123"),
                    [], "USB serial 不拿来 connect")
        // 是否自动重连：手动断开抑制、无历史不乱连、已连不重连
        expect(shouldAutoReconnect(connected: false, manualDisconnect: false,
                                   hasHistory: true), "启动未连接有历史要重试")
        expect(!shouldAutoReconnect(connected: false, manualDisconnect: true,
                                    hasHistory: true), "手动断开抑制")
        expect(!shouldAutoReconnect(connected: false, manualDisconnect: false,
                                    hasHistory: false), "无历史不乱连陌生手机")
        expect(!shouldAutoReconnect(connected: true, manualDisconnect: false,
                                    hasHistory: true), "已连不重连")
        // 配对失效判定：看到手机且连续失败>=3
        expect(pairingExpiredSuspected(mdnsSeen: true,
                                       consecutiveMdnsFailures: 3),
               "看到手机连败3次判配对失效")
        expect(!pairingExpiredSuspected(mdnsSeen: true,
                                        consecutiveMdnsFailures: 2),
               "连败2次先不判失效")
        expect(!pairingExpiredSuspected(mdnsSeen: false,
                                        consecutiveMdnsFailures: 9),
               "没看到手机不判配对失效")
        expect(!pairingExpiredSuspected(
                   mdnsSeen: true, consecutiveMdnsFailures: 9,
                   lastFailureText: "failed to connect: Connection refused"),
               "refused 是无线调试没开不判配对失效")
        expect(!pairingExpiredSuspected(
                   mdnsSeen: true, consecutiveMdnsFailures: 9,
                   lastFailureText: "failed to connect: No route to host"),
               "无路由不判配对失效")
        expect(pairingExpiredSuspected(
                   mdnsSeen: true, consecutiveMdnsFailures: 3,
                   lastFailureText: "failed to authenticate"),
               "鉴权失败连败3次判配对失效")
        expect(pairingExpiredHintText.contains("配对已失效")
               && pairingExpiredHintText.contains("原生扫码")
               && pairingExpiredHintText.contains("之后免扫"),
               "失效提示文案齐全")
        expect(syncPairingLostHintText.contains("手机上点允许确认"),
               "同步丢失提示手机确认")
        // 冷却：内不重复、过后可重试同一地址
        expect(connectAttemptOnCooldown(lastAttemptAt: 100, now: 105),
               "冷却内不重复试")
        expect(!connectAttemptOnCooldown(lastAttemptAt: 100, now: 113),
               "冷却过后可重试")
        expect(!connectAttemptOnCooldown(lastAttemptAt: nil, now: 100),
               "没试过可试")
        // connect 成功判定不误判 failed
        expect(adbConnectSucceeded("connected to 192.168.1.115:40553"),
               "connect 成功")
        expect(adbConnectSucceeded("already connected to 192.168.1.115:40553"),
               "already connected 算成功")
        expect(!adbConnectSucceeded(
            "failed to connect to '192.168.1.115:40553': Connection refused"),
               "failed 不误判成功")
        expect(!adbConnectSucceeded("cannot connect to 192.168.1.115:40553"),
               "cannot connect 不误判")
        expect(isUsableConnectAddress("192.168.1.115:40553"), "IPv4 可用")
        expect(!isUsableConnectAddress("[fe80::1]:40553"),
               "链路本地 IPv6 过滤")
        expectEqual(parseDnsSdBrowseInstances(
            "13:53:52.334  Add  2 11 local. _adb-tls-connect._tcp. adb-EXAMPLE123456-bKDmiO\n"),
            ["adb-EXAMPLE123456-bKDmiO"], "dns-sd browse 实例")
        let lookup = parseDnsSdLookup(
            "adb-x._adb-tls-connect._tcp.local. can be reached at Android.local.:40553 (interface 11)")
        expect(lookup?.host == "Android.local" && lookup?.port == 40553,
               "dns-sd lookup host/port")
        // 滚轮缩放：触控板一滑不切 2 屏
        expect(abs(mirrorScrollValue(delta: 40, precise: true) - 0.25) < 0.001,
               "精确增量40点=0.25钳制")
        expect(abs(mirrorScrollValue(delta: 16, precise: true) - 0.1) < 0.001,
               "精确增量16点=0.1")
        expect(abs(mirrorScrollValue(delta: 16, precise: true,
                                     momentum: true) - 0.05) < 0.001,
               "惯性减半")
        expect(abs(mirrorScrollValue(delta: 1, precise: false) - 0.1) < 0.001,
               "鼠标一格=0.1")
        expect(mirrorScrollValue(delta: -400, precise: true) == -0.25,
               "负向钳制")
        // 录屏收尾：0 样本/空文件/未完成一律失败删文件，有样本有文件才成功
        expect(recordFinishFailure(samples: 0, fileSize: 0,
                                   writerCompleted: false) != nil,
               "录屏0样本失败")
        expect(recordFinishFailure(samples: 0, fileSize: 9999,
                                   writerCompleted: true) != nil,
               "录屏0样本即使有文件也失败")
        expect(recordFinishFailure(samples: 10, fileSize: 0,
                                   writerCompleted: true) != nil,
               "录屏空文件失败")
        expect(recordFinishFailure(samples: 10, fileSize: 9999,
                                   writerCompleted: false) != nil,
               "录屏未完成失败")
        expect(recordFinishFailure(samples: 10, fileSize: 9999,
                                   writerCompleted: true) == nil,
               "录屏有样本有文件成功")
        expectEqual(mirrorAudioCodecName(0), "disabled", "音频禁用 id")
        expectEqual(mirrorAudioCodecName(1), "error", "音频采集失败 id")
        expectEqual(mirrorAudioCodecName(0x6f70_7573), "opus", "音频 opus id")
        expectEqual(mirrorAudioCodecName(0x0061_6163), "aac", "音频 aac id")
        expectEqual(mirrorAudioCodecName(0x0072_6177), "raw", "音频 raw id")
        expectEqual(mirrorAudioCodecName(0xdead_beef), "unknown", "音频未知 id")
        expect(!mirrorAudioShouldDrop(queuedSeconds: 0.6), "音频排程 0.6 秒不丢")
        expect(mirrorAudioShouldDrop(queuedSeconds: 0.61), "音频排程超 0.6 秒丢包")
        expectEqual(parseDnsSdAddress(
            "13:54:00.1 Add 2 11 Android.local. 192.168.1.115 120"),
            "192.168.1.115", "dns-sd -G IPv4")
    }
}
