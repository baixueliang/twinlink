import AppKit
import Foundation

// TwinLink 自建投屏窗口生命周期回归测试（2026-12-31 点投屏就崩）。
// 根因：代码创建的 NSWindow 默认 isReleasedWhenClosed=true，close()
// 时 AppKit 已 release，ARC 再释放强引用 = 过释放 -> 堆破坏，稍后
// 在 autorelease / NSTouchBarFinder map table 释放时野指针崩。
// 本测试反复 开窗 -> stop()关窗 -> 释放会话 -> 堆扰动，20 轮不崩
// 才算过。编译：与 Sources/MirrorWindow.swift + Sources/PureLogic.swift
// 一起（见 run-tests.sh），不启动 App、不碰真手机（previewOnly）。

// MirrorWindow.swift 依赖的外部符号桩（真身在 PhoneLink.swift）
let ADB = "/usr/bin/true"
let SCRCPY_SERVER: String? = nil
func runCmd(_ path: String, _ args: [String]) -> (Int32, String) { (1, "stub") }

@main
struct MirrorWindowLifetimeTests {
    @MainActor
    static func main() {
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        var ended = 0
        for i in 0..<20 {
            autoreleasepool {
                let session = MirrorNativeSession(
                    serial: "lifetime-test-\(i)", modelName: "Test",
                    quality: "均衡")
                session.previewOnly = true
                session.onEnd = { _, _ in ended += 1 }
                session.show()
                precondition(session.window != nil, "窗口应已创建")
                precondition(session.window?.isReleasedWhenClosed == false,
                             "isReleasedWhenClosed 必须为 false（过释放根因）")
                // 交替走两条关窗路径：stop() 与用户点关闭按钮
                if i % 2 == 0 {
                    session.stop()
                } else {
                    session.window?.close()
                }
                // 跑一圈 runloop，让异步 onEnd 与窗口释放落地
                RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.05))
            }
            // 堆扰动：过释放的内存被复用后才会爆出来
            var junk: [NSMutableData] = []
            for _ in 0..<2000 { junk.append(NSMutableData(length: 512)!) }
            precondition(junk.count == 2000)
        }
        RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.2))
        precondition(ended == 20, "onEnd 应回调 20 次，实际 \(ended)")
        print("投屏窗口生命周期测试全部通过：20 轮开/关窗不崩，onEnd×20")
    }
}
