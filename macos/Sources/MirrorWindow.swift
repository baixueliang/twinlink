import AppKit
import AVFoundation
import CoreMedia
import VideoToolbox

// MARK: - 自建投屏大窗口（原生解码，不贴 scrcpy 窗口）
//
// 原理：自己拉起手机上的 scrcpy-server（随包 jar），经 adb forward
// 连 video/audio/control 三条 socket（顺序固定，server 按接受
// 顺序分），H.264 用 AVSampleBufferDisplayLayer 硬解直显（无缓冲、
// DisplayImmediately，流畅优先），音频走 raw PCM（48kHz 立体声
// s16le，免解码器依赖）经 AVAudioEngine 播放、侧栏可静音；
// 鼠标/键盘/按钮走 control socket 注入。音频失败（安卓 <11
// 禁用、采集失败）只改按钮状态，绝不断画面。窗口、标题栏、
// 底部三键、侧边工具全自有，无折叠。用户选自建才用本窗口；
// 原生窗口不带组件控制栏。

// MARK: 阻塞 socket（专用线程读写，顺序严格）

final class MirrorSocket: @unchecked Sendable {
    private var fd: Int32 = -1
    private let fdLock = NSLock()
    private var currentFD: Int32 { fdLock.lock(); defer { fdLock.unlock() }; return fd }
    init?(host: String, port: Int) {
        fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return nil }
        var addr = sockaddr_in()
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = in_port_t(UInt16(port).bigEndian)
        addr.sin_addr.s_addr = inet_addr(host)
        var one: Int32 = 1
        setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, socklen_t(MemoryLayout<Int32>.size))
        let rc = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard rc == 0 else { close(fd); fd = -1; return nil }
    }
    func readExact(_ n: Int) -> Data? {
        let sock = currentFD
        guard sock >= 0 else { return nil }
        var buf = Data(count: n)
        var got = 0
        while got < n {
            let r = buf.withUnsafeMutableBytes {
                recv(sock, $0.baseAddress!.advanced(by: got), n - got, 0)
            }
            if r <= 0 { return nil }
            got += r
        }
        return buf
    }
    @discardableResult
    func write(_ data: Data) -> Bool {
        let sock = currentFD
        guard sock >= 0 else { return false }
        var sent = 0
        while sent < data.count {
            let r = data.withUnsafeBytes {
                send(sock, $0.baseAddress!.advanced(by: sent), data.count - sent, 0)
            }
            if r <= 0 { return false }
            sent += r
        }
        return true
    }
    /// 握手期设接收超时（防服务没起来时无限阻塞），出画后清掉
    /// （静止画面长时间无包是正常的，不能误断）。
    func setReceiveTimeout(_ seconds: Double) {
        let sock = currentFD
        guard sock >= 0 else { return }
        var tv = timeval(tv_sec: Int(seconds),
                         tv_usec: Int32((seconds - Double(Int(seconds))) * 1_000_000))
        setsockopt(sock, SOL_SOCKET, SO_RCVTIMEO, &tv,
                   socklen_t(MemoryLayout<timeval>.size))
    }
    func closeSocket() {
        fdLock.lock()
        let sock = fd; fd = -1
        fdLock.unlock()
        // 只关一次：重复 close 会误关被系统复用的 fd
        if sock >= 0 { shutdown(sock, SHUT_RDWR); close(sock) }
    }
}

func be32(_ d: Data, _ off: Int) -> UInt32 {
    let i = d.startIndex + off
    return UInt32(d[i]) << 24 | UInt32(d[i + 1]) << 16
        | UInt32(d[i + 2]) << 8 | UInt32(d[i + 3])
}
func be64(_ d: Data, _ off: Int) -> UInt64 {
    UInt64(be32(d, off)) << 32 | UInt64(be32(d, off + 4))
}
func appendBE<T: FixedWidthInteger>(_ v: T, to data: inout Data) {
    var be = v.bigEndian
    withUnsafeBytes(of: &be) { data.append(contentsOf: $0) }
}

// MARK: 视频视图（鼠标/滚轮/键盘 → control 注入）

final class MirrorVideoView: NSView {
    let displayLayer = CALayer()
    var sessionSize = CGSize(width: 462, height: 1024)
    var onTouch: ((Int, Int, Int) -> Void)?       // action, x, y（设备像素）
    var onScroll: ((Int, Int, Double, Double) -> Void)?
    var onText: ((String) -> Void)?
    var onKey: ((Int) -> Void)?
    private var dragging = false

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layer?.backgroundColor = NSColor(calibratedWhite: 0.07, alpha: 1).cgColor
        displayLayer.contentsGravity = .resizeAspect
        displayLayer.backgroundColor = NSColor.black.cgColor
        layer?.addSublayer(displayLayer)
    }
    required init?(coder: NSCoder) { fatalError() }
    override var acceptsFirstResponder: Bool { true }
    override func layout() {
        super.layout()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        displayLayer.frame = bounds
        CATransaction.commit()
    }
    /// 画面实际显示矩形（resizeAspect 留边后），点击映射以此为准。
    var displayedRect: NSRect {
        let vw = bounds.width, vh = bounds.height
        guard vw > 0, vh > 0, sessionSize.width > 0, sessionSize.height > 0
        else { return bounds }
        let scale = min(vw / sessionSize.width, vh / sessionSize.height)
        let w = sessionSize.width * scale, h = sessionSize.height * scale
        return NSRect(x: (vw - w) / 2, y: (vh - h) / 2, width: w, height: h)
    }
    func devicePoint(_ p: NSPoint) -> (Int, Int) {
        let r = displayedRect
        let fx = min(max((p.x - r.minX) / max(r.width, 1), 0), 1)
        let fy = min(max((p.y - r.minY) / max(r.height, 1), 0), 1)
        // NSView y 向上，设备 y 向下
        return (Int(fx * sessionSize.width),
                Int((1 - fy) * sessionSize.height))
    }
    override func mouseDown(with event: NSEvent) {
        window?.makeFirstResponder(self)
        dragging = true
        let (x, y) = devicePoint(convert(event.locationInWindow, from: nil))
        onTouch?(0, x, y)
    }
    override func mouseDragged(with event: NSEvent) {
        guard dragging else { return }
        let (x, y) = devicePoint(convert(event.locationInWindow, from: nil))
        onTouch?(2, x, y)
    }
    override func mouseUp(with event: NSEvent) {
        dragging = false
        let (x, y) = devicePoint(convert(event.locationInWindow, from: nil))
        onTouch?(1, x, y)
    }
    // 滑动归一化累积：触控板高频小增量先累积，够一档再发，
    // 避免一滑多屏/事件洪泛（业内 scrcpy 客户端同款做法）。
    private var scrollAccX = 0.0
    private var scrollAccY = 0.0
    override func scrollWheel(with event: NSEvent) {
        let (x, y) = devicePoint(convert(event.locationInWindow, from: nil))
        let precise = event.hasPreciseScrollingDeltas
        let momentum = !event.momentumPhase.isEmpty
        scrollAccX += mirrorScrollValue(
            delta: Double(event.scrollingDeltaX),
            precise: precise, momentum: momentum)
        scrollAccY += mirrorScrollValue(
            delta: Double(event.scrollingDeltaY),
            precise: precise, momentum: momentum)
        if abs(scrollAccX) >= 0.04 || abs(scrollAccY) >= 0.04
            || !precise {
            onScroll?(x, y, scrollAccX, scrollAccY)
            scrollAccX = 0; scrollAccY = 0
        }
    }
    override func keyDown(with event: NSEvent) {
        switch event.keyCode {
        case 36, 76: onKey?(66)          // Enter
        case 51: onKey?(67)              // Delete
        case 53: onKey?(4)               // Esc → 返回
        case 48: onKey?(61)              // Tab
        case 123: onKey?(21)
        case 124: onKey?(22)
        case 125: onKey?(20)
        case 126: onKey?(19)
        default:
            if let s = event.characters, !s.isEmpty,
               s.unicodeScalars.allSatisfy({ $0.value >= 0x20 }) {
                onText?(s)
            }
        }
    }
}

// MARK: 原生投屏会话 + 一体窗口

/// VideoToolbox 回调 refcon 盒：创建解码会话时 passRetained 持有本盒，
/// 盒内 weak 指回会话；teardown 时等异步帧排空、invalidate 后再
/// release 平衡。旧写法 passUnretained(self)：会话先释放而解码回调
/// 后到时就是野指针。
final class MirrorWriterBox: @unchecked Sendable {
    let writer: AVAssetWriter
    init(_ w: AVAssetWriter) { writer = w }
}

final class MirrorVTRefCon: @unchecked Sendable {
    weak var session: MirrorNativeSession?
}

/// 无边框图标钮：只展示图标，悬停轻微底色；热区=整格 frame，
/// 不止图标像素（老板 2026-12-31：右侧控件不要按钮边框）。
final class HoverIconButton: NSButton {
    override init(frame: NSRect) {
        super.init(frame: frame)
        isBordered = false
        bezelStyle = .regularSquare
        wantsLayer = true
        layer?.cornerRadius = 8
    }
    required init?(coder: NSCoder) { fatalError() }
    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        trackingAreas.forEach(removeTrackingArea)
        addTrackingArea(NSTrackingArea(
            rect: bounds,
            options: [.mouseEnteredAndExited, .activeInKeyWindow],
            owner: self, userInfo: nil))
    }
    override func mouseEntered(with event: NSEvent) {
        layer?.backgroundColor =
            NSColor.black.withAlphaComponent(0.07).cgColor
    }
    override func mouseExited(with event: NSEvent) {
        layer?.backgroundColor = NSColor.clear.cgColor
    }
}

/// 自建投屏音频播放：raw PCM s16le 48kHz 立体声 → AVAudioEngine。
/// 排程未播超 0.6 秒丢新包保低延迟；静音只调音量、不断流，
/// 恢复即时。所有状态锁保护，音频线程与主线程都可调。
final class MirrorAudioPlayer: @unchecked Sendable {
    private let engine = AVAudioEngine()
    private let node = AVAudioPlayerNode()
    private let format = AVAudioFormat(
        standardFormatWithSampleRate: 48_000, channels: 2)!
    private let lock = NSLock()
    private var started = false
    private var queuedFrames: Int64 = 0
    private var muted = false
    private(set) var packets = 0
    private(set) var scheduled = 0
    private(set) var dropped = 0

    func start() -> Bool {
        lock.lock(); defer { lock.unlock() }
        if started { return true }
        engine.attach(node)
        engine.connect(node, to: engine.mainMixerNode, format: format)
        do { try engine.start() } catch { return false }
        node.volume = muted ? 0 : 1
        node.play()
        started = true
        return true
    }

    func setMuted(_ value: Bool) {
        lock.lock(); defer { lock.unlock() }
        muted = value
        node.volume = value ? 0 : 1
    }

    func enqueue(pcm16le payload: Data) {
        let frames = payload.count / 4 // 立体声 s16 = 4 字节/帧
        guard frames > 0,
              let buffer = AVAudioPCMBuffer(
                pcmFormat: format,
                frameCapacity: AVAudioFrameCount(frames)),
              let channels = buffer.floatChannelData else { return }
        buffer.frameLength = AVAudioFrameCount(frames)
        let bytes = [UInt8](payload)
        for i in 0..<frames {
            for ch in 0..<2 {
                let offset = (i * 2 + ch) * 2
                let sample = Int16(bitPattern:
                    UInt16(bytes[offset]) | UInt16(bytes[offset + 1]) << 8)
                channels[ch][i] = Float(sample) / 32_768
            }
        }
        lock.lock()
        packets += 1
        if !started || mirrorAudioShouldDrop(
            queuedSeconds: Double(queuedFrames) / 48_000) {
            dropped += 1
            lock.unlock()
            return
        }
        queuedFrames += Int64(frames)
        scheduled += 1
        lock.unlock()
        node.scheduleBuffer(buffer) { [weak self] in
            guard let self else { return }
            self.lock.lock()
            self.queuedFrames -= Int64(frames)
            self.lock.unlock()
        }
    }

    func stop() {
        lock.lock(); defer { lock.unlock() }
        guard started else { return }
        node.stop()
        engine.stop()
        started = false
        queuedFrames = 0
    }

    var statsText: String {
        lock.lock(); defer { lock.unlock() }
        return "packets=\(packets) scheduled=\(scheduled) dropped=\(dropped)"
    }
}

@MainActor
final class MirrorNativeSession: NSObject, NSWindowDelegate {
    let serial: String
    let modelName: String
    let quality: String
    var onEnd: ((MirrorNativeSession, String?) -> Void)?
    var onAction: ((String) -> Void)?   // screenshot/record/paste/fullscreen/stop
    private(set) var window: NSWindow?
    private var videoView: MirrorVideoView?
    private var statusLabel: NSTextField?
    private var serverProc: Process?
    private var videoSock: MirrorSocket?
    private var audioSock: MirrorSocket?
    private var controlSock: MirrorSocket?
    private let audioPlayer = MirrorAudioPlayer()
    private var audioButton: NSButton?
    private var audioState = "pending" // pending|raw|disabled|error|unknown
    private var audioMuted = false
    private var forwardPort: Int = 0
    private var stopped = false
    private var formatDesc: CMVideoFormatDescription?
    private var decodeSession: VTDecompressionSession?
    private var decodeRefCon: MirrorVTRefCon?
    private var sessionW = 462
    private var sessionH = 1024
    private(set) var framesRendered = 0
    // 录屏分流：同一路 H.264 sample 同进程封装 MP4（AVAssetWriter），
    // 不切经典窗口、不重启投屏。截图取当前帧，不走 adb screencap。
    private var assetWriter: AVAssetWriter?
    private var writerInput: AVAssetWriterInput?
    private var writerAdaptor: AVAssetWriterInputPixelBufferAdaptor?
    private var recordURL: URL?
    private var recordStartPTS: CMTime?
    private var recordSamples = 0
    private(set) var isRecording = false
    var recordWhenReady = false
    private var recordButton: NSButton?
    private var lastPixelBuffer: CVPixelBuffer?
    private(set) var firstFrameAt: Date?

    init(serial: String, modelName: String, quality: String) {
        self.serial = serial
        self.modelName = modelName
        self.quality = quality
    }

    // 布局常量：严格网格，按钮等宽等高对齐
    static let railW: CGFloat = 36
    static let topH: CGFloat = 34
    static let bottomH: CGFloat = 40
    static let sideBtn: CGFloat = 36
    static let sideGap: CGFloat = 4

    var previewOnly = false
    func show() {
        guard window == nil, !stopped else { return }
        let videoH: CGFloat = 700
        let videoW = (videoH * 462 / 1024).rounded()
        let winW = videoW + Self.railW
        let winH = videoH + Self.topH + Self.bottomH
        let win = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: winW, height: winH),
            styleMask: [.titled, .closable, .miniaturizable, .resizable,
                        .fullSizeContentView],
            backing: .buffered, defer: false)
        // 根因修复（2026-12-31 点投屏就崩）：代码创建的 NSWindow 默认
        // isReleasedWhenClosed=true，close() 时 AppKit 已 release 一次，
        // ARC 再 window=nil 就是过释放 -> 堆破坏，稍后在 autorelease /
        // NSTouchBarFinder 的 map table 释放时野指针崩。必须关掉，
        // 窗口生命周期只归 ARC 的强引用管。
        win.isReleasedWhenClosed = false
        win.title = "手机投屏 · \(modelName)"
        win.titlebarAppearsTransparent = true
        win.titleVisibility = .hidden
        win.isMovableByWindowBackground = false
        win.minSize = NSSize(width: 300, height: 480)
        win.delegate = self
        win.center()
        win.setFrameAutosaveName("TwinLinkMirror-\(serial)")

        let root = NSView()
        root.wantsLayer = true
        root.layer?.backgroundColor =
            NSColor(calibratedRed: 0.93, green: 0.96, blue: 0.99, alpha: 1).cgColor
        win.contentView = root

        // 顶栏：标题居中 + 画质标注右对齐（与侧栏同宽列对齐）
        let title = NSTextField(labelWithString: "手机投屏 · \(modelName)")
        title.font = .systemFont(ofSize: 13, weight: .semibold)
        title.textColor = NSColor(calibratedWhite: 0.25, alpha: 1)
        title.alignment = .center
        title.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(title)
        let qLabel = NSTextField(labelWithString: quality)
        qLabel.font = .systemFont(ofSize: 11)
        qLabel.textColor = NSColor(calibratedWhite: 0.5, alpha: 1)
        qLabel.alignment = .center
        qLabel.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(qLabel)

        // 视频区
        let vv = MirrorVideoView()
        vv.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(vv)
        videoView = vv
        let status = NSTextField(labelWithString: "正在连接手机画面…")
        status.font = .systemFont(ofSize: 13)
        status.textColor = .white
        status.alignment = .center
        status.translatesAutoresizingMaskIntoConstraints = false
        vv.addSubview(status)
        statusLabel = status

        // 侧边工具栏：图标按钮 40×40 等距，悬停提示
        let rail = NSView()
        rail.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(rail)
        // 分类排列：音量（+在上、−在下）/ 电源 / 截图录屏 / 全屏粘贴，
        // 组间留大间隔（空 action 为分隔占位）。
        let tools: [(String, String, String)] = [
            ("volume-2", "音量加", "volUp"),
            ("volume-1", "音量减", "volDown"),
            ("volume-x", "手机声音：连接中…", "audioMute"),
            ("", "", "sep"),
            ("power", "电源", "power"),
            ("", "", "sep"),
            ("camera", "截图存桌面", "screenshot"),
            ("record", "录屏", "record"),
            ("", "", "sep"),
            ("maximize", "全屏", "fullscreen"),
            ("clipboard", "粘贴发送", "paste"),
        ]
        var prev: NSView? = nil
        for (icon, tip, action) in tools {
            if action == "sep" {
                let sep = NSView()
                sep.wantsLayer = true
                sep.layer?.backgroundColor =
                    NSColor(calibratedWhite: 0.85, alpha: 1).cgColor
                sep.translatesAutoresizingMaskIntoConstraints = false
                rail.addSubview(sep)
                NSLayoutConstraint.activate([
                    sep.centerXAnchor.constraint(equalTo: rail.centerXAnchor),
                    sep.widthAnchor.constraint(equalToConstant: 16),
                    sep.heightAnchor.constraint(equalToConstant: 1),
                    prev == nil
                        ? sep.topAnchor.constraint(
                            equalTo: rail.topAnchor, constant: 12)
                        : sep.topAnchor.constraint(
                            equalTo: prev!.bottomAnchor, constant: 8),
                ])
                prev = sep
                continue
            }
            let b = makeIconButton(icon: icon, tip: tip, action: action)
            if action == "record" { recordButton = b }
            if action == "audioMute" { audioButton = b }
            rail.addSubview(b)
            NSLayoutConstraint.activate([
                b.leadingAnchor.constraint(equalTo: rail.leadingAnchor),
                b.trailingAnchor.constraint(equalTo: rail.trailingAnchor),
                b.heightAnchor.constraint(equalToConstant: Self.sideBtn),
                prev == nil
                    ? b.topAnchor.constraint(equalTo: rail.topAnchor, constant: 12)
                    : b.topAnchor.constraint(equalTo: prev!.bottomAnchor,
                                             constant: Self.sideGap),
            ])
            prev = b
        }
        let stopBtn = makeIconButton(icon: "x",
                                     tip: "停止投屏", action: "stop")
        stopBtn.image = appIconNSImage("x", size: 20, color: .systemRed)
        rail.addSubview(stopBtn)
        NSLayoutConstraint.activate([
            stopBtn.leadingAnchor.constraint(equalTo: rail.leadingAnchor),
            stopBtn.trailingAnchor.constraint(equalTo: rail.trailingAnchor),
            stopBtn.heightAnchor.constraint(equalToConstant: Self.sideBtn),
            stopBtn.bottomAnchor.constraint(equalTo: rail.bottomAnchor,
                                            constant: -12),
        ])

        // 底栏三键：≡ ⌂ ↩ 等宽 76×38，组居中（相对视频区）
        let bottom = NSView()
        bottom.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(bottom)
        let navs: [(String, String, Int)] = [
            ("menu", "多任务", 187),
            ("home", "主页", 3),
            ("undo", "返回", 4),
        ]
        var navBtns: [NSButton] = []
        for (icon, tip, code) in navs {
            let b = HoverIconButton()
            b.image = appIconNSImage(
                icon, size: 20,
                color: NSColor(calibratedWhite: 0.22, alpha: 1))
            b.imagePosition = .imageOnly
            b.bezelStyle = .regularSquare
            b.isBordered = false
            b.contentTintColor = NSColor(calibratedWhite: 0.22, alpha: 1)
            b.toolTip = tip
            b.tag = code
            b.target = self
            b.action = #selector(navKey(_:))
            b.translatesAutoresizingMaskIntoConstraints = false
            bottom.addSubview(b)
            navBtns.append(b)
        }

        NSLayoutConstraint.activate([
            title.topAnchor.constraint(equalTo: root.topAnchor, constant: 10),
            title.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 44),
            title.trailingAnchor.constraint(equalTo: rail.leadingAnchor),
            qLabel.centerYAnchor.constraint(equalTo: title.centerYAnchor),
            qLabel.leadingAnchor.constraint(equalTo: rail.leadingAnchor),
            qLabel.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -4),

            vv.topAnchor.constraint(equalTo: root.topAnchor, constant: Self.topH),
            vv.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            vv.trailingAnchor.constraint(equalTo: rail.leadingAnchor),
            vv.bottomAnchor.constraint(equalTo: bottom.topAnchor),

            rail.topAnchor.constraint(equalTo: root.topAnchor, constant: Self.topH),
            rail.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            rail.widthAnchor.constraint(equalToConstant: Self.railW),
            rail.bottomAnchor.constraint(equalTo: bottom.topAnchor),

            bottom.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            bottom.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            bottom.bottomAnchor.constraint(equalTo: root.bottomAnchor),
            bottom.heightAnchor.constraint(equalToConstant: Self.bottomH),

            status.centerXAnchor.constraint(equalTo: vv.centerXAnchor),
            status.centerYAnchor.constraint(equalTo: vv.centerYAnchor),

            navBtns[1].centerXAnchor.constraint(equalTo: vv.centerXAnchor),
            navBtns[1].centerYAnchor.constraint(equalTo: bottom.centerYAnchor),
            navBtns[0].trailingAnchor.constraint(
                equalTo: navBtns[1].leadingAnchor, constant: -8),
            navBtns[0].centerYAnchor.constraint(equalTo: bottom.centerYAnchor),
            navBtns[2].leadingAnchor.constraint(
                equalTo: navBtns[1].trailingAnchor, constant: 8),
            navBtns[2].centerYAnchor.constraint(equalTo: bottom.centerYAnchor),
        ])
        for b in navBtns {
            NSLayoutConstraint.activate([
                b.widthAnchor.constraint(equalToConstant: 64),
                b.heightAnchor.constraint(equalToConstant: 34),
            ])
        }
        // 分隔线：顶栏下 / 底栏上 / 侧栏左，1px 对齐网格
        for (isH, anchor) in [(true, Self.topH), (true, -Self.bottomH)] {
            let line = NSView()
            line.wantsLayer = true
            line.layer?.backgroundColor =
                NSColor(calibratedWhite: 0.85, alpha: 1).cgColor
            line.translatesAutoresizingMaskIntoConstraints = false
            root.addSubview(line)
            NSLayoutConstraint.activate([
                line.leadingAnchor.constraint(equalTo: root.leadingAnchor),
                line.trailingAnchor.constraint(equalTo: root.trailingAnchor),
                line.heightAnchor.constraint(equalToConstant: 1),
                anchor > 0
                    ? line.topAnchor.constraint(equalTo: root.topAnchor,
                                                constant: anchor)
                    : line.bottomAnchor.constraint(equalTo: root.bottomAnchor,
                                                   constant: anchor),
            ])
            _ = isH
        }

        vv.onTouch = { [weak self] action, x, y in
            self?.sendTouch(action: action, x: x, y: y)
        }
        vv.onScroll = { [weak self] x, y, dx, dy in
            self?.sendScroll(x: x, y: y, dx: dx, dy: dy)
        }
        vv.onText = { [weak self] s in self?.sendText(s) }
        vv.onKey = { [weak self] code in self?.sendKey(code) }

        window = win
        if ProcessInfo.processInfo.environment["PHONELINK_MIRROR_CAPTURE"] != nil {
            scheduleTestCapture()
        }
        win.makeKeyAndOrderFront(nil)
        win.makeFirstResponder(vv)
        if !previewOnly { startStream() }
    }

    private func makeIconButton(icon: String, tip: String,
                                action: String) -> NSButton {
        let b = HoverIconButton()
        b.image = appIconNSImage(
            icon, size: 20,
            color: NSColor(calibratedWhite: 0.28, alpha: 1))
        b.imagePosition = .imageOnly
        b.bezelStyle = .regularSquare
        b.isBordered = false
        b.contentTintColor = NSColor(calibratedWhite: 0.28, alpha: 1)
        b.toolTip = tip
        b.identifier = NSUserInterfaceItemIdentifier(action)
        b.target = self
        b.action = #selector(toolAction(_:))
        b.translatesAutoresizingMaskIntoConstraints = false
        return b
    }

    @objc private func navKey(_ sender: NSButton) { sendKey(sender.tag) }

    @objc private func toolAction(_ sender: NSButton) {
        switch sender.identifier?.rawValue {
        case "volDown": sendKey(25)
        case "volUp": sendKey(24)
        case "audioMute":
            audioMuted.toggle()
            audioPlayer.setMuted(audioMuted)
            renderAudioButton()
        case "power": sendKey(26)
        case "fullscreen": window?.toggleFullScreen(nil)
        case "record": toggleNativeRecord()
        case "screenshot": saveFrameScreenshot()
        case "stop": stop()
        case let a?: onAction?(a)
        default: break
        }
    }

    /// 电脑端静音按钮状态（手机音量键是 volUp/volDown，别混）：
    /// 音频不可用时禁用并在悬停提示说明原因，画面照常。
    private func renderAudioButton() {
        guard let b = audioButton else { return }
        let on = audioState == "raw" && !audioMuted
        b.image = appIconNSImage(on ? "volume-2" : "volume-x", size: 20,
                                 color: NSColor(calibratedWhite: 0.28, alpha: 1))
        b.isEnabled = audioState != "disabled" && audioState != "error"
            && audioState != "unknown"
        b.toolTip =
            audioState == "disabled"
                ? "手机安卓版本不支持音频转发（需安卓 11 以上），画面不受影响"
            : audioState == "error" || audioState == "unknown"
                ? "手机音频采集失败（安卓 11 需解锁亮屏时开始投屏），画面不受影响"
            : audioState == "pending" ? "手机声音：连接中…"
            : audioMuted ? "已静音（电脑端），点此恢复手机声音"
            : "手机声音已开，点此静音（电脑端）"
    }

    // MARK: control 消息

    func sendControl(_ data: Data) {
        let sock = controlSock
        DispatchQueue.global(qos: .userInteractive).async {
            _ = sock?.write(data)
        }
    }
    func sendKey(_ code: Int) {
        for action: UInt8 in [0, 1] {
            var d = Data([0, action])
            appendBE(Int32(code), to: &d)
            appendBE(Int32(0), to: &d)
            appendBE(Int32(0), to: &d)
            sendControl(d)
        }
    }
    func sendTouch(action: Int, x: Int, y: Int) {
        var d = Data([2, UInt8(action)])
        appendBE(Int64(-1), to: &d)
        appendBE(Int32(x), to: &d)
        appendBE(Int32(y), to: &d)
        appendBE(UInt16(min(sessionW, 65535)), to: &d)
        appendBE(UInt16(min(sessionH, 65535)), to: &d)
        appendBE(UInt16(action == 1 ? 0 : 0xFFFF), to: &d)
        appendBE(Int32(1), to: &d)
        appendBE(Int32(action == 1 ? 0 : 1), to: &d)
        sendControl(d)
    }
    func sendScroll(x: Int, y: Int, dx: Double, dy: Double) {
        func fp(_ v: Double) -> Int16 {
            Int16(min(max(v, -1), 1) * 32767)
        }
        var d = Data([3])
        appendBE(Int32(x), to: &d)
        appendBE(Int32(y), to: &d)
        appendBE(UInt16(min(sessionW, 65535)), to: &d)
        appendBE(UInt16(min(sessionH, 65535)), to: &d)
        appendBE(fp(dx), to: &d)
        appendBE(fp(dy), to: &d)
        appendBE(Int32(0), to: &d)
        sendControl(d)
    }
    func sendText(_ s: String) {
        let utf8 = Data(s.utf8)
        var d = Data([1])
        appendBE(UInt32(utf8.count), to: &d)
        d.append(utf8)
        sendControl(d)
    }

    // MARK: 流启动（后台线程）

    private func startStream() {
        let serial = self.serial
        let quality = self.quality
        DispatchQueue.global(qos: .userInteractive).async { [weak self] in
            guard let self else { return }
            func fail(_ msg: String) {
                Task { @MainActor in self.finish(error: msg) }
            }
            let jar = SCRCPY_SERVER
                ?? "/opt/homebrew/share/scrcpy/scrcpy-server"
            guard FileManager.default.fileExists(atPath: jar) else {
                fail("找不到随包 scrcpy-server"); return
            }
            let scid = String(format: "%08x",
                              UInt32.random(in: 1...0x7FFF_FFFF))
            let remoteJar = "/data/local/tmp/twinlink-server-\(scid).jar"
            var (rc, out) = runCmd(ADB, ["-s", serial, "push", jar, remoteJar])
            guard rc == 0 else { fail("推送投屏服务失败：\(out)"); return }
            (rc, out) = runCmd(ADB, ["-s", serial, "forward", "tcp:0",
                                     "localabstract:scrcpy_\(scid)"])
            guard rc == 0,
                  let port = Int(out.trimmingCharacters(
                    in: .whitespacesAndNewlines)) else {
                fail("建立投屏通道失败：\(out)"); return
            }
            let params = nativeMirrorParams(quality: quality)
            let serverArgs = "CLASSPATH=\(remoteJar) app_process / "
                + "com.genymobile.scrcpy.Server 5.2 log_level=info "
                + "scid=\(scid) tunnel_forward=true audio=true "
                + "audio_codec=raw control=true "
                + "max_size=\(params.maxSize) video_bit_rate=\(params.bitRate) "
                + "max_fps=\(params.maxFps) cleanup=false stay_awake=true"
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: ADB)
            proc.arguments = ["-s", serial, "shell", serverArgs]
            proc.standardOutput = Pipe()
            proc.standardError = Pipe()
            do { try proc.run() } catch {
                fail("启动投屏服务失败：\(error.localizedDescription)"); return
            }
            Task { @MainActor in
                if self.stopped {
                    proc.terminate()
                    DispatchQueue.global().async {
                        _ = runCmd(ADB, ["-s", serial, "forward",
                                         "--remove", "tcp:\(port)"])
                    }
                } else {
                    self.serverProc = proc
                    self.forwardPort = port
                }
            }
            // 握手重试（2026-12-31 真机根因）：adb forward 在手机端
            // scrcpy-server 还没监听时就会接受本机连接、随即断开
            // （EOF），connect 成功不等于服务就绪。必须整组重连
            // video+audio+control 并重试读 dummy/设备名/codec，直到
            // 服务真正起来；先开齐三条再读（顺序开读会死等），
            // 顺序固定 video→audio→control。audio 的 codec id 由
            // 音频线程异步读（采集初始化可能慢），不阻塞出画。
            var established: (MirrorSocket, MirrorSocket, MirrorSocket)? = nil
            for attempt in 0..<60 {
                if attempt > 0 { Thread.sleep(forTimeInterval: 0.2) }
                guard let video = MirrorSocket(host: "127.0.0.1", port: port),
                      let audio = MirrorSocket(host: "127.0.0.1", port: port),
                      let control = MirrorSocket(host: "127.0.0.1", port: port)
                else { continue }
                video.setReceiveTimeout(2)
                let ok = video.readExact(1) != nil          // dummy byte
                    && video.readExact(64) != nil           // 设备名
                    && (video.readExact(4).map {
                        be32($0, 0) == 0x6832_3634 } ?? false) // "h264"
                if ok {
                    video.setReceiveTimeout(0)
                    established = (video, audio, control)
                    break
                }
                video.closeSocket()
                audio.closeSocket()
                control.closeSocket()
                if !proc.isRunning { break }
            }
            guard let (video, audio, control) = established else {
                fail("投屏流握手失败（服务未就绪）"); return
            }
            Task { @MainActor in
                if self.stopped {
                    video.closeSocket()
                    audio.closeSocket()
                    control.closeSocket()
                } else {
                    self.videoSock = video
                    self.audioSock = audio
                    self.controlSock = control
                }
            }
            DispatchQueue.global(qos: .userInteractive).async { [weak self] in
                self?.audioLoop(audio: audio)
            }
            self.readLoop(video: video)
        }
    }

    /// 媒体包循环（后台线程）：session 包更新尺寸，config 建格式，
    /// media 包转 AVCC 喂显示层（立即显示、零缓冲）。
    private nonisolated func readLoop(video: MirrorSocket) {
        while let header = video.readExact(12) {
            let flags = be64(header, 0)
            if flags >> 63 == 1 {
                // session 包：u32 flags | u32 w | u32 h（共 12 字节）
                let w = Int(be32(header, 4)), h = Int(be32(header, 8))
                Task { @MainActor in
                    self.sessionW = w; self.sessionH = h
                    self.videoView?.sessionSize = CGSize(width: w, height: h)
                    self.videoView?.needsLayout = true
                }
                continue
            }
            let size = Int(be32(header, 8))
            guard size > 0, size < 16_000_000,
                  let payload = video.readExact(size) else { break }
            let isConfig = (flags >> 62) & 1 == 1
            Task { @MainActor in
                self.handlePacket(payload, isConfig: isConfig)
            }
        }
        Task { @MainActor in
            if !self.stopped { self.finish(error: "投屏连接已断开") }
        }
    }

    /// 音频包循环（后台线程）：先读 4 字节 codec id，raw 才收包
    /// 播放；禁用/失败/未知只改按钮状态，socket 保持、画面照常。
    /// 包格式与视频相同（12 字节头），config 包忽略（raw 无参数）。
    private nonisolated func audioLoop(audio: MirrorSocket) {
        let statsPath = ProcessInfo.processInfo
            .environment["PHONELINK_MIRROR_AUDIO_STATS"]
        func writeStats(state: String) {
            guard let statsPath else { return }
            try? "codec=\(state) \(audioPlayer.statsText)\n".write(
                toFile: statsPath, atomically: true, encoding: .utf8)
        }
        guard let codecBytes = audio.readExact(4) else {
            Task { @MainActor in
                if !self.stopped {
                    self.audioState = "error"
                    self.renderAudioButton()
                }
            }
            writeStats(state: "error")
            return
        }
        let state = mirrorAudioCodecName(be32(codecBytes, 0))
        writeStats(state: state)
        guard state == "raw" else {
            Task { @MainActor in
                self.audioState = state
                self.renderAudioButton()
            }
            return
        }
        let started = audioPlayer.start()
        Task { @MainActor in
            self.audioState = started ? "raw" : "error"
            self.renderAudioButton()
        }
        guard started else { return }
        var packets = 0
        while let header = audio.readExact(12) {
            let flags = be64(header, 0)
            if flags >> 63 == 1 { continue } // session 包音频不会发，跳过
            let size = Int(be32(header, 8))
            guard size > 0, size <= 1_000_000,
                  let payload = audio.readExact(size) else { break }
            if (flags >> 62) & 1 == 1 { continue } // config 包忽略
            audioPlayer.enqueue(pcm16le: payload)
            packets += 1
            if packets % 100 == 0 { writeStats(state: state) }
        }
        writeStats(state: state)
        Task { @MainActor in
            if !self.stopped {
                self.audioState = "error"
                self.renderAudioButton()
            }
        }
    }

    /// 录屏分流：不切窗口，同进程把解码帧重编码成 MP4 存桌面。
    /// 不走 H.264 透传封装：中途点录屏先到 P 帧、关键帧久等不来，
    /// 透传 writer 收尾必失败（2026-12-31 真机两次复现）；像素
    /// 缓冲重编码每帧都是完整画面，随点随录。
    func toggleNativeRecord() {
        if isRecording { finishNativeRecord(); return }
        guard let fmt = formatDesc, lastPixelBuffer != nil else {
            onAction?("record-failed:画面还没出来，等投屏出画再录")
            return
        }
        let dims = CMVideoFormatDescriptionGetDimensions(fmt)
        let name = "手机录屏-\(Int(Date().timeIntervalSince1970)).mp4"
        let url = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Desktop/\(name)")
        guard let writer = try? AVAssetWriter(outputURL: url,
                                              fileType: .mp4) else {
            onAction?("record-failed:录屏文件建不出来")
            return
        }
        let input = AVAssetWriterInput(
            mediaType: .video,
            outputSettings: [
                AVVideoCodecKey: AVVideoCodecType.h264,
                AVVideoWidthKey: Int(dims.width),
                AVVideoHeightKey: Int(dims.height),
            ])
        input.expectsMediaDataInRealTime = true
        guard writer.canAdd(input) else {
            onAction?("record-failed:录屏编码不支持当前画面尺寸")
            return
        }
        writer.add(input)
        let adaptor = AVAssetWriterInputPixelBufferAdaptor(
            assetWriterInput: input,
            sourcePixelBufferAttributes: [
                kCVPixelBufferPixelFormatTypeKey as String:
                    kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
                kCVPixelBufferWidthKey as String: Int(dims.width),
                kCVPixelBufferHeightKey as String: Int(dims.height),
                kCVPixelBufferIOSurfacePropertiesKey as String: [:],
            ])
        guard writer.startWriting() else {
            onAction?("record-failed:\(writer.error?.localizedDescription ?? "录屏启动失败")")
            return
        }
        assetWriter = writer; writerInput = input
        writerAdaptor = adaptor; recordURL = url
        recordStartPTS = nil; recordSamples = 0; isRecording = true
        recordButton?.image = appIconNSImage("stop-circle", size: 20,
                                             color: .systemRed)
        recordButton?.toolTip = "停止录屏"
        onAction?("record-started")
    }

    func finishNativeRecord() {
        guard isRecording, let writer = assetWriter else { return }
        isRecording = false
        recordButton?.image = appIconNSImage(
            "record", size: 20,
            color: NSColor(calibratedWhite: 0.28, alpha: 1))
        recordButton?.toolTip = "录屏"
        writerInput?.markAsFinished()
        let url = recordURL
        let samples = recordSamples
        assetWriter = nil; writerInput = nil; writerAdaptor = nil
        recordURL = nil
        recordSamples = 0
        // 0 样本（静止画面）：不走 finishWriting，取消并删空文件报失败
        if samples <= 0 {
            writer.cancelWriting()
            if let url { try? FileManager.default.removeItem(at: url) }
            onAction?("record-failed:"
                + (recordFinishFailure(samples: samples, fileSize: 0,
                                       writerCompleted: false) ?? "录屏失败"))
            return
        }
        let box = MirrorWriterBox(writer)
        writer.finishWriting { [weak self] in
            let status = box.writer.status
            let writerError = box.writer.error?.localizedDescription
            Task { @MainActor in
                let size = url.flatMap {
                    (try? FileManager.default.attributesOfItem(
                        atPath: $0.path)[.size] as? NSNumber)?.int64Value
                } ?? 0
                if let failure = recordFinishFailure(
                    samples: samples, fileSize: size,
                    writerCompleted: status == .completed) {
                    if let url {
                        try? FileManager.default.removeItem(at: url)
                    }
                    self?.onAction?("record-failed:\(failure)"
                        + (writerError.map { "（\($0)）" } ?? ""))
                } else if let url {
                    self?.onAction?("record-done:\(url.path)")
                }
            }
        }
    }

    /// 截图取帧：直接取当前解码帧存桌面，不切窗口、不怕锁屏时序。
    func saveFrameScreenshot() {
        guard let buf = lastPixelBuffer else {
            onAction?("screenshot-failed:画面还没出来")
            return
        }
        var cg: CGImage?
        let status = VTCreateCGImageFromCVPixelBuffer(buf, options: nil,
                                                      imageOut: &cg)
        guard status == noErr, let cg else {
            onAction?("screenshot-failed:取帧失败")
            return
        }
        let rep = NSBitmapImageRep(cgImage: cg)
        guard let png = rep.representation(using: .png, properties: [:])
        else {
            onAction?("screenshot-failed:图片编码失败")
            return
        }
        let name = "手机截图-\(Int(Date().timeIntervalSince1970)).png"
        let url = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Desktop/\(name)")
        do {
            try png.write(to: url)
            onAction?("screenshot-done:\(name)")
        } catch {
            onAction?("screenshot-failed:\(error.localizedDescription)")
        }
    }

    private func handlePacket(_ payload: Data, isConfig: Bool) {
        guard !stopped else { return }
        if isConfig {
            if let (sps, pps) = extractSPSPPS(payload) {
                var fmt: CMVideoFormatDescription?
                let status = sps.withUnsafeBytes { spsBuf in
                    pps.withUnsafeBytes { ppsBuf in
                        CMVideoFormatDescriptionCreateFromH264ParameterSets(
                            allocator: kCFAllocatorDefault,
                            parameterSetCount: 2,
                            parameterSetPointers: [
                                spsBuf.baseAddress!.assumingMemoryBound(to: UInt8.self),
                                ppsBuf.baseAddress!.assumingMemoryBound(to: UInt8.self)],
                            parameterSetSizes: [sps.count, pps.count],
                            nalUnitHeaderLength: 4,
                            formatDescriptionOut: &fmt)
                    }
                }
                if status == noErr, let fmt {
                    formatDesc = fmt
                    teardownDecodeSession()
                    var session: VTDecompressionSession?
                    let refConBox = MirrorVTRefCon()
                    refConBox.session = self
                    var callback = VTDecompressionOutputCallbackRecord(
                        decompressionOutputCallback: { refcon, _, status, _, imageBuffer, _, _ in
                            guard status == noErr, let imageBuffer,
                                  let refcon else { return }
                            let box = Unmanaged<MirrorVTRefCon>
                                .fromOpaque(refcon).takeUnretainedValue()
                            guard let me = box.session else { return }
                            // CVPixelBufferGetIOSurface 是 Get 规则：
                            // 调用方不拥有返回值，必须 takeUnretainedValue
                            // 让 ARC 正常 retain。旧写法 takeRetainedValue
                            // 凭空多 release 一次，IOSurface 被过释放后
                            // 图层 setContents / 解码池复用时野指针崩
                            // （2026-12-31 13:39 真机两份崩溃日志）。
                            // 同时把 imageBuffer 一起带进异步块保活到上屏。
                            let surface = CVPixelBufferGetIOSurface(imageBuffer)?
                                .takeUnretainedValue()
                            let keepAlive = imageBuffer
                            Task { @MainActor in
                                _ = keepAlive
                                guard !me.stopped else { return }
                                CATransaction.begin()
                                CATransaction.setDisableActions(true)
                                me.videoView?.displayLayer.contents = surface
                                CATransaction.commit()
                                me.lastPixelBuffer = keepAlive
                                me.framesRendered += 1
                                if me.isRecording,
                                   let adaptor = me.writerAdaptor,
                                   adaptor.assetWriterInput
                                       .isReadyForMoreMediaData {
                                    let now = CMClockGetTime(
                                        CMClockGetHostTimeClock())
                                    let start = me.recordStartPTS ?? now
                                    if me.recordStartPTS == nil {
                                        me.recordStartPTS = start
                                        me.assetWriter?.startSession(
                                            atSourceTime: .zero)
                                    }
                                    if adaptor.append(
                                        keepAlive,
                                        withPresentationTime:
                                            CMTimeSubtract(now, start)) {
                                        me.recordSamples += 1
                                    }
                                }
                                if me.firstFrameAt == nil {
                                    me.firstFrameAt = Date()
                                    if me.recordWhenReady {
                                        me.recordWhenReady = false
                                        me.toggleNativeRecord()
                                    }
                                    me.statusLabel?.isHidden = true
                                    me.scheduleTestCapture()
                                    me.scheduleTestActions()
                                }
                            }
                        },
                        decompressionOutputRefCon:
                            Unmanaged.passRetained(refConBox).toOpaque())
                    let attrs: [String: Any] = [
                        kCVPixelBufferPixelFormatTypeKey as String:
                            kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
                        kCVPixelBufferIOSurfacePropertiesKey as String: [:],
                    ]
                    let createStatus = VTDecompressionSessionCreate(
                        allocator: kCFAllocatorDefault,
                        formatDescription: fmt,
                        decoderSpecification: nil,
                        imageBufferAttributes: attrs as CFDictionary,
                        outputCallback: &callback,
                        decompressionSessionOut: &session)
                    if createStatus == noErr, let session {
                        decodeSession = session
                        decodeRefCon = refConBox
                    } else {
                        // 创建失败：平衡 passRetained，不留泄漏
                        Unmanaged.passUnretained(refConBox).release()
                    }
                }
            }
            return
        }
        guard let fmt = formatDesc, videoView != nil else { return }
        let avcc = annexBToAVCC(payload)
        var block: CMBlockBuffer?
        guard CMBlockBufferCreateWithMemoryBlock(
            allocator: kCFAllocatorDefault, memoryBlock: nil,
            blockLength: avcc.count, blockAllocator: kCFAllocatorDefault,
            customBlockSource: nil, offsetToData: 0, dataLength: avcc.count,
            flags: 0, blockBufferOut: &block) == noErr, let block else { return }
        let copied = avcc.withUnsafeBytes {
            CMBlockBufferReplaceDataBytes(with: $0.baseAddress!,
                                          blockBuffer: block,
                                          offsetIntoDestination: 0,
                                          dataLength: avcc.count)
        }
        guard copied == noErr else { return }
        var timing = CMSampleTimingInfo(
            duration: .invalid,
            presentationTimeStamp: CMClockGetTime(CMClockGetHostTimeClock()),
            decodeTimeStamp: .invalid)
        var sample: CMSampleBuffer?
        guard CMSampleBufferCreateReady(
            allocator: kCFAllocatorDefault, dataBuffer: block,
            formatDescription: fmt, sampleCount: 1,
            sampleTimingEntryCount: 1, sampleTimingArray: &timing,
            sampleSizeEntryCount: 0, sampleSizeArray: nil,
            sampleBufferOut: &sample) == noErr, let sample else { return }
        guard let decodeSession else { return }
        var infoFlags = VTDecodeInfoFlags()
        VTDecompressionSessionDecodeFrame(
            decodeSession, sampleBuffer: sample,
            flags: [._EnableAsynchronousDecompression],
            frameRefcon: nil, infoFlagsOut: &infoFlags)
    }

    private var testActionsScheduled = false
    /// 真机验收钩子：PHONELINK_MIRROR_TEST_ACTIONS=1 时首帧后自动
    /// 截图取帧 + 录屏分流 5 秒，验证不切窗口、不崩、文件落桌面。
    func scheduleTestActions() {
        guard !testActionsScheduled,
              ProcessInfo.processInfo
                .environment["PHONELINK_MIRROR_TEST_ACTIONS"] != nil
        else { return }
        testActionsScheduled = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in
            self?.saveFrameScreenshot()
            self?.toggleNativeRecord()
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 7) { [weak self] in
            self?.toggleNativeRecord()
        }
    }

    /// 真机验收钩子：PHONELINK_MIRROR_CAPTURE=/path.png 时首帧后
    /// 3 秒把窗口内容渲染成图并写帧数统计到同名 .txt。
    private var captureScheduled = false
    private var capturedForTest = false
    private func captureForTestIfNeeded() {
        guard !capturedForTest,
              let path = ProcessInfo.processInfo
                .environment["PHONELINK_MIRROR_CAPTURE"],
              let view = window?.contentView else { return }
        capturedForTest = true
        view.layoutSubtreeIfNeeded()
        if let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) {
            view.cacheDisplay(in: view.bounds, to: rep)
            if let png = rep.representation(using: .png, properties: [:]) {
                try? png.write(to: URL(fileURLWithPath: path))
            }
        }
        let stats = "frames=\(framesRendered) session=\(sessionW)x\(sessionH)\n"
        try? stats.write(toFile: path + ".txt", atomically: true,
                         encoding: .utf8)
    }
    private func scheduleTestCapture() {
        guard !captureScheduled else { return }
        captureScheduled = true
        guard ProcessInfo.processInfo
            .environment["PHONELINK_MIRROR_CAPTURE"] != nil else { return }
        let start = Date()
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in
            guard let self else { return }
            _ = start
            self.captureForTestIfNeeded()
        }
    }

    /// 排空异步解码帧 -> invalidate -> 平衡 refcon 的 passRetained。
    /// 顺序不能反：先 release 盒，迟到的回调就摸野指针。
    private func teardownDecodeSession() {
        if let decodeSession {
            VTDecompressionSessionWaitForAsynchronousFrames(decodeSession)
            VTDecompressionSessionInvalidate(decodeSession)
            self.decodeSession = nil
        }
        if let box = decodeRefCon {
            decodeRefCon = nil
            Unmanaged.passUnretained(box).release()
        }
    }

    func stop() {
        if isRecording { finishNativeRecord() }
        finish(error: nil)
    }

    private func finish(error: String?) {
        guard !stopped else { return }
        stopped = true
        teardownDecodeSession()
        audioPlayer.stop()
        videoSock?.closeSocket()
        audioSock?.closeSocket()
        controlSock?.closeSocket()
        serverProc?.terminate()
        if forwardPort > 0 {
            let port = forwardPort, serial = self.serial
            DispatchQueue.global().async {
                _ = runCmd(ADB, ["-s", serial, "forward", "--remove",
                                 "tcp:\(port)"])
            }
        }
        captureForTestIfNeeded()
        let win = window
        window = nil
        win?.delegate = nil
        win?.close()
        let callback = onEnd
        onEnd = nil
        // onEnd 延到下一 runloop：不在 windowWillClose 通知栈里释放
        // 会话/窗口，也不在关窗处理中同步拉起经典回退窗口。async 块
        // 强持有 self 与 win，两者活过 close 处理后再释放。
        DispatchQueue.main.async { [self] in
            _ = win
            callback?(self, error)
        }
    }

    func windowWillClose(_ notification: Notification) {
        finish(error: nil)
    }
}
