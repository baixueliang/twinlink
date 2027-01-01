import SwiftUI
import AppKit
import UniformTypeIdentifiers

struct SmallToggle: View {
    var title: String
    @Binding var isOn: Bool
    var onChange: () -> Void
    var body: some View {
        HStack {
            Text(title).font(.system(size: 13)).foregroundColor(ink)
            Spacer()
            Toggle("", isOn: $isOn)
                .toggleStyle(.switch).controlSize(.small).labelsHidden()
                .onChange(of: isOn) { _, _ in onChange() }
        }
    }
}

/// 画质与屏幕内容（投屏页折叠内，只留这一处；原齿轮弹窗已删）。
struct MirrorSettingsCard: View {
    @ObservedObject var m: Model
    var body: some View {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 2) {
                    ForEach(["流畅", "均衡", "清晰"], id: \.self) { q in
                        Button(action: { m.quality = q; m.applyMirrorSettings() }) {
                            Text(q)
                                .font(.system(size: 12.5, weight: m.quality == q ? .semibold : .regular))
                                .foregroundColor(m.quality == q ? ink : subInk)
                                .frame(maxWidth: .infinity).padding(.vertical, 5)
                                .background(m.quality == q ? Color.white : Color.clear, in: Capsule())
                                .contentShape(Capsule())
                                .shadow(color: m.quality == q ? Color.black.opacity(0.10) : .clear, radius: 3, y: 1)
                        }.buttonStyle(PressableStyle())
                    }
                }
                .padding(3)
                .background(Color.black.opacity(0.06), in: Capsule())
                SmallToggle(title: "自建投屏窗口（关=原生窗口，无组件控制栏）", isOn: $m.mirrorNativeWindow) {
                    UserDefaults.standard.set(m.mirrorNativeWindow, forKey: "mirrorNativeWindow")
                    m.applyMirrorSettings()
                }
                SmallToggle(title: "熄屏投屏（手机屏幕关着照样操作）", isOn: $m.screenOff) { m.applyMirrorSettings() }
                SmallToggle(title: "投屏时手机保持常亮", isOn: $m.stayAwake) { m.applyMirrorSettings() }
                Text("改完立刻生效，正在投屏会自动重启窗口。")
                    .font(.system(size: 12)).foregroundColor(subInk)
                    .fixedSize(horizontal: false, vertical: true)
            }
    }
}

/// 发送框输入框：⌘V 粘贴图片/文件时拦截并自动发送（不往框里
/// 塞文件名），粘贴纯文字/链接照常填进框里等点「发送」。
/// SwiftUI TextField 拦不住非文字粘贴，故用 NSTextField 子类
/// 在 key equivalent 阶段判断剪贴板内容再决定放行与否；
/// onPasteCommand 作菜单粘贴的兜底（同一次粘贴靠 Model 里
/// 剪贴板版本去重，不会发两遍）。
struct SendField: NSViewRepresentable {
    var placeholder: String
    @Binding var text: String
    var shouldInterceptPaste: () -> Bool
    var onPasteNonText: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(parent: self) }

    func makeNSView(context: Context) -> PasteInterceptTextField {
        let field = PasteInterceptTextField()
        field.placeholderString = placeholder
        field.stringValue = text
        field.font = .systemFont(ofSize: 13)
        field.textColor = NSColor(calibratedWhite: 0.12, alpha: 1)
        // 不用系统方形 bezel（截图里方框与胶囊按钮不搭、文字贴边）：
        // 自绘圆角底 + 左右内边距，文字垂直居中。
        field.bezelStyle = .squareBezel
        field.isBordered = false
        field.drawsBackground = false
        field.wantsLayer = true
        field.layer?.backgroundColor =
            NSColor.white.withAlphaComponent(0.85).cgColor
        field.layer?.cornerRadius = 18
        field.layer?.borderWidth = 1
        field.layer?.borderColor =
            NSColor.black.withAlphaComponent(0.10).cgColor
        field.cell = PaddedTextFieldCell(textCell: "")
        field.focusRingType = .none
        field.delegate = context.coordinator
        field.shouldInterceptPaste = shouldInterceptPaste
        field.onPasteNonText = onPasteNonText
        field.setContentHuggingPriority(.defaultLow, for: .horizontal)
        field.setContentCompressionResistancePriority(.defaultLow,
                                                      for: .horizontal)
        field.setContentHuggingPriority(.required, for: .vertical)
        field.setContentCompressionResistancePriority(.required,
                                                      for: .vertical)
        field.heightAnchor.constraint(equalToConstant: 36).isActive = true
        return field
    }

    func updateNSView(_ field: PasteInterceptTextField,
                      context: Context) {
        context.coordinator.parent = self
        if field.stringValue != text { field.stringValue = text }
        field.placeholderString = placeholder
        field.shouldInterceptPaste = shouldInterceptPaste
        field.onPasteNonText = onPasteNonText
    }

    final class Coordinator: NSObject, NSTextFieldDelegate {
        var parent: SendField
        init(parent: SendField) { self.parent = parent }
        func controlTextDidChange(_ notification: Notification) {
            guard let field = notification.object
                    as? PasteInterceptTextField else { return }
            if parent.text != field.stringValue {
                parent.text = field.stringValue
            }
        }
    }
}

/// 输入框内边距：左右 12、文字垂直居中（系统 cell 默认贴边偏上）。
final class PaddedTextFieldCell: NSTextFieldCell {
    override func drawingRect(forBounds rect: NSRect) -> NSRect {
        var r = super.drawingRect(forBounds: rect)
        r.origin.x += 12
        r.size.width -= 24
        let h = cellSize(forBounds: rect).height
        r.origin.y = rect.origin.y + (rect.height - h) / 2
        r.size.height = h
        return r
    }
    override func edit(withFrame rect: NSRect, in controlView: NSView,
                       editor textObj: NSText, delegate: Any?,
                       event: NSEvent?) {
        super.edit(withFrame: drawingRect(forBounds: rect),
                   in: controlView, editor: textObj,
                   delegate: delegate, event: event)
    }
    override func select(withFrame rect: NSRect, in controlView: NSView,
                         editor textObj: NSText, delegate: Any?,
                         start selStart: Int, length selLength: Int) {
        super.select(withFrame: drawingRect(forBounds: rect),
                     in: controlView, editor: textObj,
                     delegate: delegate, start: selStart,
                     length: selLength)
    }
}

final class PasteInterceptTextField: NSTextField {
    var shouldInterceptPaste: (() -> Bool)?
    var onPasteNonText: (() -> Void)?

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        let mods = event.modifierFlags
            .intersection(.deviceIndependentFlagsMask)
        if mods == .command,
           event.charactersIgnoringModifiers?.lowercased() == "v",
           shouldInterceptPaste?() == true {
            onPasteNonText?()
            return true
        }
        return super.performKeyEquivalent(with: event)
    }
}

/// 统一发送框：粘贴/拖入任何内容自动判断去向，回执在框下显示。
struct SendCard: View {
    @ObservedObject var m: Model
    @State var dropHover = false
    var body: some View {
        Card(tint: dropHover ? Color(red: 0.86, green: 0.95, blue: 0.89).opacity(0.9)
                               : .white.opacity(0.62)) {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    AppIcon(name: "send", size: 16, color: accentBlue)
                    VStack(alignment: .leading, spacing: 1) {
                        Text("发送到手机")
                            .font(.system(size: 14.5, weight: .semibold))
                            .foregroundColor(ink)
                        Text("发给当前设备：\(m.currentDeviceName)")
                            .font(.system(size: 11.5)).foregroundColor(subInk)
                    }
                    Spacer()
                    if !m.pendingSends.isEmpty {
                        Text("暂存 \(m.pendingSends.count) 条")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundColor(Color.orange)
                            .padding(.horizontal, 7).padding(.vertical, 2)
                            .background(Color.orange.opacity(0.14), in: Capsule())
                    }
                }
                SendField(
                        placeholder: "粘贴链接、文字、图片或文件到这里",
                        text: $m.sendText,
                        shouldInterceptPaste: {
                            m.pasteboardHasFileOrImage()
                        },
                        onPasteNonText: { m.pasteIntoSendBox() })
                        .frame(minWidth: 0, maxWidth: .infinity)
                        .frame(height: 36)
                        .onPasteCommand(of: [.fileURL, .image]) { _ in
                            m.pasteIntoSendBox()
                        }
                    PillButton(title: "发送", fillWidth: true, color: accentBlue,
                               enabled: !m.sendText
                                   .trimmingCharacters(in: .whitespaces).isEmpty) {
                        m.sendToPhone()
                    }
                HStack(spacing: 8) {
                    PillButton(title: "粘贴发送 ⌘V", fillWidth: true,
                               neutral: true,
                               busy: m.busyTasks["sendImage"] != nil) {
                        m.pasteIntoSendBox()
                    }
                    PillButton(title: "发图片", fillWidth: true,
                               neutral: true) {
                        m.pickAndSendImages()
                    }
                    PillButton(title: "发文件", fillWidth: true,
                               neutral: true) {
                        m.pickAndSendFiles()
                    }
                }
                Text(dropHover ? "松手就发到手机"
                     : "链接在手机打开 · 文字进剪贴板 · 图片进相册 · 文件进 Download · APK 自动安装，粘贴图片/文件或直接拖到这张卡片上也能发")
                    .font(.system(size: 11.5))
                    .foregroundColor(dropHover ? accentGreen : subInk)
                    .fixedSize(horizontal: false, vertical: true)
                if !m.anyChannelOnline {
                    Text("手机未连接：发的内容会先暂存，连上后自动发，不会丢。")
                        .font(.system(size: 11.5)).foregroundColor(Color.orange)
                        .fixedSize(horizontal: false, vertical: true)
                }
                ForEach(m.sendReceipts) { receipt in
                    HStack(alignment: .top, spacing: 6) {
                        AppIcon(name: receipt.pending ? "clock"
                                          : (receipt.ok ? "check" : "alert"),
                                size: 12,
                                color: receipt.pending ? Color.orange
                                          : (receipt.ok ? accentGreen
                                              : Color.red.opacity(0.85)))
                        Text(receipt.text)
                            .font(.system(size: 12))
                            .foregroundColor(subInk)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
        }
        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous)
            .stroke(dropHover ? accentGreen : Color.clear, lineWidth: 1.6))
        .onDrop(of: [.fileURL, .image, .plainText], isTargeted: $dropHover) { providers in
            for provider in providers {
                if provider.hasItemConformingToTypeIdentifier("public.file-url") {
                    _ = provider.loadObject(ofClass: URL.self) { url, _ in
                        if let url = url {
                            // 与原文件区拖放同一语义：APK 自动安装，
                            // 图片进相册，其余文件进 Download
                            Task { @MainActor in m.handleDropped([url]) }
                        }
                    }
                } else if provider.hasItemConformingToTypeIdentifier("public.image") {
                    _ = provider.loadDataRepresentation(
                        forTypeIdentifier: "public.image") { data, _ in
                        if let data = data,
                           let rep = NSBitmapImageRep(data: data),
                           let png = rep.representation(using: .png, properties: [:]) {
                            Task { @MainActor in
                                m.sendImageData(png, label: "拖入的图片")
                            }
                        }
                    }
                } else {
                    _ = provider.loadObject(ofClass: NSString.self) { text, _ in
                        if let text = text as? NSString {
                            Task { @MainActor in m.sendBoxText(text as String) }
                        }
                    }
                }
            }
            return true
        }
    }
}

/// Agent 接入内容（设置页折叠内；未接入只占一行入口，不摆整宽紫钮）。
/// 小白先复制一句话，高级配置折叠。
struct AgentCard: View {
    @ObservedObject var m: Model
    @State var showAdvanced = false
    var body: some View {
            VStack(alignment: .leading, spacing: 10) {
                Text(m.agentServiceRunning
                     ? (m.connected
                        ? "已接入，手机也已连接。复制下面一句话发给 Agent 就能开始。"
                        : "已接入，但手机投屏还没连。先连上手机，再把一句话发给 Agent。")
                     : "还没接入：点下面「启动接入服务」，再复制一句话发给 Agent。")
                    .font(.system(size: 12.5)).foregroundColor(subInk)
                    .fixedSize(horizontal: false, vertical: true)
                Button(action: {
                    m.copyAgentText(agentSkillSentence(skillPath: m.agentSkillPath),
                                    label: "给 Agent 的一句话")
                }) {
                    HStack(spacing: 8) {
                        AppIcon(name: "copy", size: 16, color: .white)
                        Text("复制给 Agent 的一句话")
                            .font(.system(size: 14.5, weight: .semibold))
                    }
                    .foregroundColor(.white)
                    .frame(maxWidth: .infinity).padding(.vertical, 12)
                    .background(accentBlue,
                                in: RoundedRectangle(cornerRadius: 12,
                                                     style: .continuous))
                }
                .buttonStyle(PressableStyle())
                Text("复制后粘贴发给 Agent 即可，它会先确认手机在线，再告诉你它能做什么。")
                    .font(.system(size: 11.5)).foregroundColor(subInk)
                    .fixedSize(horizontal: false, vertical: true)
                if !m.agentServiceRunning {
                    PillButton(title: "启动接入服务", neutral: true) {
                        m.startAgentService()
                    }
                }
                if !m.agentStatus.isEmpty {
                    Text(m.agentStatus)
                        .font(.system(size: 12)).foregroundColor(accentGreen)
                        .fixedSize(horizontal: false, vertical: true)
                }
                DisclosureGroup(isExpanded: $showAdvanced) {
                    VStack(alignment: .leading, spacing: 10) {
                        Text("MCP 配置：给支持 MCP 的 Agent（如 Claude Code、Cursor）粘贴到它的配置里，Agent 就能直接调用手机工具。")
                            .font(.system(size: 12)).foregroundColor(subInk)
                            .fixedSize(horizontal: false, vertical: true)
                        HStack(spacing: 8) {
                            PillButton(title: "复制 MCP 配置", fillWidth: true, neutral: true) {
                                m.copyAgentText(agentMcpConfig(agentDir: m.agentDir),
                                                label: "MCP 配置")
                            }
                            PillButton(title: "复制 CLI 用法", fillWidth: true, neutral: true) {
                                m.copyAgentText(agentCliExamples(agentDir: m.agentDir),
                                                label: "CLI 用法")
                            }
                        }
                        Text("API 地址：Agent 用 HTTP 调用手机的地址（只在这台 Mac 本机）。")
                            .font(.system(size: 12)).foregroundColor(subInk)
                            .fixedSize(horizontal: false, vertical: true)
                        Text(AGENT_API_ADDRESS)
                            .font(.system(size: 12, design: .monospaced))
                            .foregroundColor(ink)
                            .textSelection(.enabled)
                        Text("token：Agent 调用时带的钥匙，证明是你的 Agent。别发给别人；怀疑泄露就重置。")
                            .font(.system(size: 12)).foregroundColor(subInk)
                            .fixedSize(horizontal: false, vertical: true)
                        HStack(spacing: 8) {
                            PillButton(title: "复制地址", fillWidth: true, neutral: true) {
                                m.copyAgentText(AGENT_API_ADDRESS, label: "API 地址")
                            }
                            PillButton(title: "复制 token", fillWidth: true, neutral: true) {
                                m.copyAgentText(m.agentToken, label: "token")
                            }
                            PillButton(title: "重置 token", fillWidth: true,
                                       neutral: true) {
                                m.resetAgentToken()
                            }
                        }
                        HStack(spacing: 8) {
                            if m.agentServiceRunning {
                                PillButton(title: "停止接入服务", fillWidth: true,
                                           neutral: true) {
                                    m.stopAgentService()
                                }
                            }
                            PillButton(title: "刷新接入状态", fillWidth: true, neutral: true) {
                                m.refreshAgentAccess()
                            }
                        }
                    }
                    .padding(.top, 8)
                } label: {
                    Text("高级：MCP 配置 / API 地址 / token")
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundColor(ink)
                }
            }
        .onAppear { m.refreshAgentAccess() }
    }
}

struct AppsTab: View {
    @ObservedObject var m: Model
    @State var search = ""
    var filtered: [PhoneApp] {
        if search.isEmpty { return m.apps }
        return m.apps.filter { $0.name.localizedCaseInsensitiveContains(search)
            || $0.pkg.localizedCaseInsensitiveContains(search) }
    }
    let colors: [Color] = [accentBlue, accentGreen, Color(red: 0.95, green: 0.62, blue: 0.15),
                           Color(red: 0.55, green: 0.40, blue: 0.95), Color(red: 0.92, green: 0.35, blue: 0.45),
                           Color(red: 0.10, green: 0.65, blue: 0.70)]
    var body: some View {
        VStack(spacing: 12) {
            HStack {
                Field(placeholder: "搜索应用", text: $search)
                Button(action: { m.loadApps() }) {
                    AppIcon(name: "refresh", size: 13, color: subInk)
                        .frame(width: 34, height: 30)
                }.buttonStyle(PressableStyle())
            }
            Group {
                if !m.connected {
                    Text("连上手机后，这里显示手机上的应用，点图标直接在手机打开。")
                        .font(.system(size: 12.5)).foregroundColor(subInk)
                        .fixedSize(horizontal: false, vertical: true)
                } else if m.appsLoading {
                    HStack { ProgressView().controlSize(.small); Text("正在加载应用…")
                        .font(.system(size: 12.5)).foregroundColor(subInk) }
                } else if filtered.isEmpty {
                    Text("还没加载应用，点右上角刷新。").font(.system(size: 12.5)).foregroundColor(subInk)
                } else {
                    ScrollView(showsIndicators: false) {
                        LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 10), count: 4),
                                  spacing: 14) {
                            ForEach(Array(filtered.enumerated()), id: \.element.id) { i, app in
                                Button(action: { m.launchApp(app) }) {
                                    VStack(spacing: 5) {
                                        Text(String(app.name.prefix(1)))
                                            .font(.system(size: 19, weight: .semibold))
                                            .foregroundColor(.white)
                                            .frame(width: 46, height: 46)
                                            .background(colors[i % colors.count],
                                                        in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                                        Text(app.name).font(.system(size: 11)).foregroundColor(ink)
                                            .lineLimit(1)
                                    }
                                }.buttonStyle(PressableStyle())
                            }
                        }
                        .padding(.vertical, 4)
                    }
                    .frame(height: 430)
                }
            }
        }
        .onAppear { if m.connected && m.apps.isEmpty { m.loadApps() } }
    }
}

/// 文件与相册（发送页折叠内，点开才加载；拖放统一在发送卡，
/// 这里不再摆第二个拖放卡）。
struct FilesTabV4: View {
    @ObservedObject var m: Model
    @State var mode = 0 // 0 文件 1 相册
    @State var search = ""
    @State var confirmDelete = false
    @State var renameTarget: PhoneFile? = nil
    @State var renameText = ""
    @State var newFolderText = ""
    @State var showNewFolder = false

    var filtered: [PhoneFile] {
        if search.isEmpty { return m.fileEntries }
        return m.fileEntries.filter { $0.name.localizedCaseInsensitiveContains(search) }
    }
    var albumGroups: [(String, [PhoneFile])] {
        let fmt = DateFormatter(); fmt.dateFormat = "yyyy年M月d日"
        var dict: [String: [PhoneFile]] = [:]
        var order: [String] = []
        for item in m.albumEntries {
            let key = item.date.map { fmt.string(from: $0) } ?? "未知日期"
            if dict[key] == nil { order.append(key) }
            dict[key, default: []].append(item)
        }
        return order.map { ($0, dict[$0] ?? []) }
    }

    var body: some View {
        VStack(spacing: 12) {
            CapsuleTabs(names: ["文件", "相册"], selection: $mode)
                .onChange(of: mode) { _, v in
                    if v == 1 && m.albumEntries.isEmpty { m.loadAlbum() }
                    if v == 0 { m.refreshFileEntries() }
                }

            if mode == 0 { fileManager } else { album }
        }
        .alert("删除选中的 \(m.selectedFiles.count) 项？", isPresented: $confirmDelete) {
            Button("取消", role: .cancel) {}
            Button("删除", role: .destructive) { m.deleteSelected() }
        } message: {
            Text("会从手机上删掉，删了找不回来。")
        }
        .alert("重命名", isPresented: Binding(get: { renameTarget != nil },
                                             set: { if !$0 { renameTarget = nil } })) {
            TextField("新名字", text: $renameText)
            Button("取消", role: .cancel) { renameTarget = nil }
            Button("确定") {
                if let t = renameTarget { m.renameFile(t.name, to: renameText) }
                renameTarget = nil
            }
        }
        .alert("新建文件夹", isPresented: $showNewFolder) {
            TextField("文件夹名", text: $newFolderText)
            Button("取消", role: .cancel) {}
            Button("创建") { m.makeFolder(newFolderText); newFolderText = "" }
        }
    }

    var fileManager: some View {
        VStack(spacing: 12) {
            HStack(spacing: 2) {
                ForEach(Array([("Download", "/sdcard/Download"), ("相册目录", "/sdcard/DCIM/Camera"),
                               ("根目录", "/sdcard")].enumerated()), id: \.offset) { _, item in
                    Button(action: { m.phoneDir = item.1; m.selectedFiles = []; m.refreshFileEntries() }) {
                        Text(item.0)
                            .font(.system(size: 12, weight: m.phoneDir == item.1 ? .semibold : .regular))
                            .foregroundColor(m.phoneDir == item.1 ? ink : subInk)
                            .frame(maxWidth: .infinity).padding(.vertical, 5)
                            .background(m.phoneDir == item.1 ? Color.white : Color.clear, in: Capsule())
                            .shadow(color: m.phoneDir == item.1 ? Color.black.opacity(0.10) : .clear, radius: 3, y: 1)
                    }.buttonStyle(PressableStyle())
                }
                Button(action: { m.refreshFileEntries() }) {
                    AppIcon(name: "refresh", size: 12, color: subInk)
                        .frame(width: 32, height: 26)
                }.buttonStyle(PressableStyle())
            }
            .padding(3)
            .background(Color.black.opacity(0.06), in: Capsule())

            Field(placeholder: "搜索文件", text: $search)

            HStack(spacing: 8) {
                PillButton(title: "取到 Mac（\(m.selectedFiles.count)）", fillWidth: true, color: accentBlue,
                           enabled: m.connected && !m.selectedFiles.isEmpty) { m.pullSelected() }
                PillButton(title: "删除", fillWidth: true, neutral: true,
                           enabled: m.connected && !m.selectedFiles.isEmpty) { confirmDelete = true }
                PillButton(title: "新建文件夹", fillWidth: true, neutral: true,
                           enabled: m.connected) { showNewFolder = true }
            }

            Card {
                ScrollView(showsIndicators: false) {
                    VStack(alignment: .leading, spacing: 2) {
                        if filtered.isEmpty {
                            Text(m.connected ? "这个文件夹是空的，或换个搜索词。"
                                             : "连上手机后，这里显示手机文件，可多选取到 Mac。")
                                .font(.system(size: 12.5)).foregroundColor(subInk)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        ForEach(filtered) { f in
                            HStack(spacing: 9) {
                                Button(action: {
                                    if m.selectedFiles.contains(f.name) { m.selectedFiles.remove(f.name) }
                                    else { m.selectedFiles.insert(f.name) }
                                }) {
                                    AppIcon(name: m.selectedFiles.contains(f.name)
                                          ? "check" : "circle", size: 15,
                                        color: m.selectedFiles.contains(f.name) ? accentGreen : subInk)
                                        .frame(width: 28, height: 28)
                                        .contentShape(Rectangle())
                                }.buttonStyle(PressableStyle())
                                AppIcon(name: f.isDir ? "folder" : "file",
                                        size: 13,
                                        color: f.isDir ? Color(red: 0.95, green: 0.62, blue: 0.15) : accentBlue)
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(f.name).font(.system(size: 13)).foregroundColor(ink)
                                        .lineLimit(1).truncationMode(.middle)
                                    if let d = f.date {
                                        Text("\(d.formatted(date: .abbreviated, time: .shortened)) · \(sizeText(f.size))")
                                            .font(.system(size: 11)).foregroundColor(subInk)
                                    }
                                }
                                Spacer()
                                Button(action: { renameTarget = f; renameText = f.name }) {
                                    AppIcon(name: "pencil", size: 12, color: subInk)
                                        .frame(width: 28, height: 28)
                                        .contentShape(Rectangle())
                                }.buttonStyle(PressableStyle())
                                Button(action: { m.pullFile(f.name) }) {
                                    AppIcon(name: "download", size: 15,
                                            color: subInk)
                                        .frame(width: 28, height: 28)
                                        .contentShape(Rectangle())
                                }.buttonStyle(PressableStyle())
                            }
                            .padding(.vertical, 5)
                            Divider().opacity(0.5)
                        }
                    }
                }
                .frame(height: 300)
            }
        }
        .onAppear { if m.connected { m.refreshFileEntries() } }
    }

    var album: some View {
        VStack(spacing: 12) {
            HStack(spacing: 8) {
                PillButton(title: "导出选中（\(m.selectedAlbum.count)）", fillWidth: true, color: accentBlue,
                           enabled: m.connected && !m.selectedAlbum.isEmpty) { m.exportSelectedAlbum() }
                PillButton(title: m.albumLoading ? "加载中…" : "刷新相册",
                           fillWidth: true, neutral: true,
                           enabled: m.connected && !m.albumLoading) { m.loadAlbum() }
                if m.albumLoading { ProgressView().controlSize(.small) }
            }
            Card {
                if !m.connected {
                    Text("连上手机后，这里按日期显示相册照片和视频，多选一键导出到 Mac。")
                        .font(.system(size: 12.5)).foregroundColor(subInk)
                        .fixedSize(horizontal: false, vertical: true)
                } else if m.albumEntries.isEmpty {
                    Text(m.albumLoading ? "正在加载相册…" : "相册是空的，点「刷新相册」。")
                        .font(.system(size: 12.5)).foregroundColor(subInk)
                } else {
                    ScrollView(showsIndicators: false) {
                        VStack(alignment: .leading, spacing: 12) {
                            ForEach(albumGroups, id: \.0) { group in
                                Text(group.0).font(.system(size: 12.5, weight: .semibold)).foregroundColor(ink)
                                LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 8), count: 4),
                                          spacing: 8) {
                                    ForEach(group.1) { item in
                                        Button(action: {
                                            if m.selectedAlbum.contains(item.name) { m.selectedAlbum.remove(item.name) }
                                            else { m.selectedAlbum.insert(item.name) }
                                        }) {
                                            ZStack(alignment: .topTrailing) {
                                                if let thumb = m.thumbs[item.name] {
                                                    Image(nsImage: thumb).resizable().scaledToFill()
                                                        .frame(width: 72, height: 72).clipped()
                                                        .clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
                                                } else {
                                                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                                                        .fill(Color.black.opacity(0.06))
                                                        .frame(width: 72, height: 72)
                                                        .overlay(AppIcon(name: item.name.lowercased().hasSuffix(".mp4")
                                                                       ? "play" : "image",
                                                            size: 16, color: subInk))
                                                }
                                                if m.selectedAlbum.contains(item.name) {
                                                    AppIcon(name: "check", size: 15,
                                                            color: accentGreen)
                                                        .background(Circle().fill(Color.white))
                                                        .padding(3)
                                                }
                                            }
                                        }.buttonStyle(PressableStyle())
                                    }
                                }
                            }
                        }
                    }
                    .frame(height: 360)
                }
            }
        }
        .onAppear { if m.connected && m.albumEntries.isEmpty { m.loadAlbum() } }
    }

    func sizeText(_ bytes: Int64) -> String {
        if bytes <= 0 { return "" }
        let f = ByteCountFormatter()
        f.countStyle = .file
        return f.string(fromByteCount: bytes)
    }
}

// MARK: - 体验优化新增界面

struct ToastOverlay: View {
    @ObservedObject var m: Model
    var body: some View {
        VStack(spacing: 8) {
            ForEach(m.toasts) { item in
                HStack(spacing: 8) {
                    AppIcon(name: item.ok ? "check" : "alert", size: 14,
                            color: item.ok ? accentGreen : Color.orange)
                    Text(item.text)
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundColor(.white)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(.horizontal, 14).padding(.vertical, 9)
                .background(Color.black.opacity(0.78), in: Capsule())
                .shadow(color: Color.black.opacity(0.25), radius: 8, y: 3)
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .animation(.easeOut(duration: 0.22), value: m.toasts.map { $0.id })
        .frame(maxWidth: 400)
        .padding(.bottom, 12)
        .padding(.horizontal, 16)
        .allowsHitTesting(false)
    }
}

/// 手机 App 下载（连接页页尾一行折叠；已装/同步已通时整行消失，
/// 由连接页控制显隐）。展开后：投屏已通一键推送随包 APK 为主，
/// 下载二维码兜底。
struct CompanionDownloadCard: View {
    @ObservedObject var m: Model
    @State var expanded = false
    @State var showQR = false
    var body: some View {
        FoldCard(title: "装手机 App（可选）",
                 subtitle: "投屏不用装；通知同步、剪贴板、文件快传要装",
                 icon: "download",
                 expanded: $expanded) {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    Text(m.connected
                         ? "点「一键安装」推送随包 APK，装好后需手机 App 扫码连接同步。"
                         : "先连上投屏通道就能一键推送安装；没连上先扫二维码下载。")
                        .font(.system(size: 12)).foregroundColor(subInk)
                        .fixedSize(horizontal: false, vertical: true)
                        .layoutPriority(1)
                    Spacer(minLength: 8)
                    PillButton(title: "一键安装", fixedWidth: deviceButtonWidth,
                               color: accentBlue,
                               enabled: m.connected) {
                        m.installCompanionAPK()
                    }
                }
                if !m.companionInstallStatus.isEmpty {
                    Text(m.companionInstallStatus)
                        .font(.system(size: 12)).foregroundColor(accentBlue)
                        .fixedSize(horizontal: false, vertical: true)
                }
                DisclosureGroup(isExpanded: $showQR) {
                    VStack(spacing: 8) {
                        if let img = m.companionDownloadQR {
                            Image(nsImage: img)
                                .resizable().interpolation(.none)
                                .frame(width: 140, height: 140)
                                .padding(8)
                                .background(Color.white,
                                            in: RoundedRectangle(
                                                cornerRadius: 12,
                                                style: .continuous))
                        }
                        Text("手机扫码下载 TwinLink 手机版，装好打开扫「App 扫码」配对。")
                            .font(.system(size: 12)).foregroundColor(subInk)
                            .multilineTextAlignment(.center)
                            .fixedSize(horizontal: false, vertical: true)
                        Field(placeholder: "下载链接（可改）",
                              text: $m.companionDownloadURL)
                            .onSubmit { m.saveCompanionDownloadURL() }
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.top, 6)
                } label: {
                    Text("扫二维码下载（兜底）")
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundColor(ink).lineLimit(1)
                }
            }
        }
    }
}

/// 设备列表（连接页顶部）：每台一行投屏●同步●电量，当前台高亮，
/// 投屏中置顶。点行设为当前设备（投屏/发送/同步都作用于它）；
/// 每行可投屏/停投屏、断单台（不影响其他台）、补缺的通道。
/// 扫描手机是这里的主入口：自动扫描 + 手动 IP 兜底。
struct DeviceListCard: View {
    @ObservedObject var m: Model
    var goMethod: (ConnMode) -> Void
    @State var showManualIP = false
    /// 待确认断开的设备行（断开只在行内「⋯」菜单，点了先确认）。
    @State var confirmDisconnect: DeviceRow? = nil

    var body: some View {
        Card(tint: Color(red: 0.86, green: 0.93, blue: 1.0).opacity(0.85)) {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    AppIcon(name: "connect", size: 18, color: accentBlue)
                    VStack(alignment: .leading, spacing: 1) {
                        Text("扫描手机 · 设备列表")
                            .font(.system(size: 16, weight: .bold))
                            .foregroundColor(ink).lineLimit(1)
                        Text("同一 Wi-Fi 自动找到手机，点一行设为当前设备")
                            .font(.system(size: 11.5)).foregroundColor(subInk)
                            .lineLimit(1).truncationMode(.tail)
                    }
                    .layoutPriority(1)
                    Spacer(minLength: 8)
                    Button(action: {
                        m.startDiscovery(); m.refresh()
                        m.toast("正在重新扫描附近的手机…")
                    }) {
                        AppIcon(name: "refresh", size: 13, color: accentBlue)
                            .frame(width: 30, height: 30)
                            .background(Color.white.opacity(0.6), in: Circle())
                    }
                    .buttonStyle(PressableStyle())
                    .help("重新扫描")
                }
                if m.deviceRows.isEmpty {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text(m.discoveryStatus)
                            .font(.system(size: 12.5)).foregroundColor(subInk)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    Text("扫不到？依次查：手机和 Mac 同一个 Wi-Fi、手机 TwinLink 开着、关手机 VPN。还不行就用下面其他方式，或手动输 IP。")
                        .font(.system(size: 11.5)).foregroundColor(subInk)
                        .fixedSize(horizontal: false, vertical: true)
                } else {
                    // 同步配对记录丢失但发现了手机：一键连接+手机确认
                    // 即可恢复，明说不用扫码，免得用户去扫错码。
                    if m.pairedPhones.isEmpty && !m.discovered.isEmpty {
                        Text(syncPairingLostHintText)
                            .font(.system(size: 12, weight: .medium))
                            .foregroundColor(accentBlue)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    // 配对失效提示只在顶部状态条出现一次，设备卡不重复摆
                    ForEach(m.deviceRows) { row in
                        deviceRow(row,
                                  showCurrentBadge: m.deviceRows.count > 1)
                    }
                    Text(m.discoveryStatus)
                        .font(.system(size: 11.5)).foregroundColor(subInk)
                        .fixedSize(horizontal: false, vertical: true)
                }
                DisclosureGroup(isExpanded: $showManualIP) {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("在手机 TwinLink 里能看到手机 IP，填进来直接连同步通道。")
                            .font(.system(size: 11.5)).foregroundColor(subInk)
                            .fixedSize(horizontal: false, vertical: true)
                        HStack(spacing: 8) {
                            Field(placeholder: "手机 IP，如 192.168.1.100",
                                  text: $m.manualIP)
                            PillButton(title: "连接", fixedWidth: deviceButtonWidth, color: accentBlue,
                                       enabled: !m.manualIP
                                           .trimmingCharacters(in: .whitespaces)
                                           .isEmpty && m.connectingHost == nil) {
                                let host = m.manualIP
                                    .trimmingCharacters(in: .whitespaces)
                                m.connectDiscovered(DiscoveredPhone(
                                    name: host, host: host, port: PHONE_PORT))
                            }
                        }
                    }
                    .padding(.top, 6)
                } label: {
                    Text("扫不到？手动输手机 IP")
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundColor(ink).lineLimit(1)
                }
            }
        }
        .confirmationDialog(
            confirmDisconnect.map { disconnectTitle($0) + "？" } ?? "",
            isPresented: Binding(
                get: { confirmDisconnect != nil },
                set: { if !$0 { confirmDisconnect = nil } }),
            titleVisibility: .visible,
            presenting: confirmDisconnect) { row in
            Button(disconnectTitle(row), role: .destructive) {
                m.disconnectDevice(row)
                confirmDisconnect = nil
            }
            Button("取消", role: .cancel) { confirmDisconnect = nil }
        } message: { row in
            Text(disconnectMessage(row))
        }
    }

    /// 断开语义三词统一：投屏通=断开投屏，只有同步配对=解除配对。
    func disconnectTitle(_ row: DeviceRow) -> String {
        row.mirrorOn ? "断开投屏" : "解除配对"
    }
    func disconnectMessage(_ row: DeviceRow) -> String {
        row.mirrorOn
            ? "断开 \(row.name) 的投屏连接，同步配对保留。之后点「重新连接」或重新扫码就能恢复。"
            : "解除与 \(row.name) 的同步配对，通知和剪贴板不再同步。之后需手机 App 重新扫码连接。"
    }

    @ViewBuilder
    func deviceRow(_ row: DeviceRow, showCurrentBadge: Bool) -> some View {
        HStack(alignment: .center, spacing: 10) {
            Button(action: { m.selectDevice(row) }) {
                HStack(spacing: 10) {
                    AppIcon(name: "phone", size: 17,
                            color: row.mirrorOn || row.syncSeen
                                         ? accentGreen : subInk)
                        .frame(width: 34, height: 34)
                        .background(accentGreen.opacity(0.13),
                                    in: RoundedRectangle(cornerRadius: 9,
                                                         style: .continuous))
                    VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 4) {
                            Text(row.name)
                                .font(.system(size: 14, weight: .medium))
                                .foregroundColor(ink).lineLimit(1)
                                .truncationMode(.tail)
                            // 单设备不摆多设备概念：只有多台才显「当前」
                            if row.isCurrent && showCurrentBadge {
                                Text("当前")
                                    .font(.system(size: 10, weight: .semibold))
                                    .foregroundColor(.white)
                                    .lineLimit(1)
                                    .padding(.horizontal, 4).padding(.vertical, 1)
                                    .background(accentBlue, in: Capsule())
                            }
                            if row.isMirroring {
                                Text("投屏中")
                                    .font(.system(size: 10, weight: .semibold))
                                    .foregroundColor(accentGreen)
                                    .lineLimit(1)
                                    .padding(.horizontal, 4).padding(.vertical, 1)
                                    .background(accentGreen.opacity(0.14),
                                                in: Capsule())
                            }
                        }
                        HStack(spacing: 10) {
                            channelDot(label: "投屏", on: row.mirrorOn)
                            channelDot(label: "同步",
                                       on: row.syncReachable == true
                                           || (row.syncPaired
                                               && row.syncReachable == nil))
                            Text(row.battery.map { "电量 \($0)%" } ?? "电量 —")
                                .font(.system(size: 11.5))
                                .foregroundColor(subInk).lineLimit(1)
                                .fixedSize(horizontal: true, vertical: false)
                        }
                    }
                    .layoutPriority(1)
                }
                .frame(minWidth: 158, maxWidth: .infinity,
                       alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(PressableStyle())
            .help(row.isCurrent ? "当前设备，投屏/发送/同步都作用于它"
                                : "点设为当前设备")
            VStack(alignment: .trailing, spacing: 6) {
                rowButtons(row)
            }
            .frame(minWidth: 150, maxWidth: 168)
            // 操作区占满剩余宽度到右边缘：单钮撑满、双钮等分。
        }
        .padding(.horizontal, 10).padding(.vertical, 8)
        .background(row.isCurrent ? accentBlue.opacity(0.10)
                    : Color.white.opacity(0.35),
                    in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous)
            .stroke(row.isCurrent ? accentBlue.opacity(0.55) : Color.clear,
                    lineWidth: 1.2))
    }

    /// 设备行操作区：一个主钮 + 「⋯」菜单（断开收进菜单带确认，
    /// 红色钮不常驻）。主钮定宽 74、菜单定宽 34，所有行边缘齐平；
    /// 长文案跨整行（74+6+34=114）。
    @ViewBuilder
    func rowButtons(_ row: DeviceRow) -> some View {
        if m.connectingHost != nil && m.connectingHost == row.host {
            HStack(spacing: 6) {
                ProgressView().controlSize(.small)
                Text("等确认…").font(.system(size: 12, weight: .semibold))
                    .foregroundColor(accentBlue).lineLimit(1)
            }
            .frame(height: deviceButtonHeight)
            .frame(maxWidth: .infinity)
            .background(accentBlue.opacity(0.12), in: Capsule())
        } else if row.mirrorOn {
            HStack(spacing: 6) {
                PillButton(title: row.isMirroring ? "停投屏" : "投屏",
                           fillWidth: true,
                           color: accentGreen,
                           neutral: row.isMirroring) {
                    m.selectDevice(row)
                    m.toggleMirror(serial: row.serial)
                }
                disconnectMenu(row)
            }
            if !row.syncPaired && row.syncSeen && !row.host.isEmpty {
                // 同步配对记录丢失但已发现手机：直接「连接」走
                // connect-request 手机确认恢复，不用扫码（顶部提示
                // 说的正是这个钮；投屏已通时以前只给扫码钮，提示
                // 与界面对不上，2027-01-01 真机实测）。
                PillButton(title: "连接", fillWidth: true,
                           color: accentBlue,
                           enabled: m.connectingHost == nil) {
                    if let phone = m.discovered.first(where: {
                        $0.host == row.host
                    }) {
                        m.connectDiscovered(phone)
                    }
                }
            } else if !row.syncPaired {
                // 写清需手机 App 扫码连接，点跳「App 扫码」二维码处
                PillButton(title: "App 扫码补同步",
                           fillWidth: true,
                           color: accentBlue) {
                    m.selectDevice(row)
                    goMethod(.appQR)
                }
            }
        } else if row.syncSeen && !row.syncPaired {
            HStack(spacing: 6) {
                PillButton(title: "连接", fillWidth: true,
                           color: accentBlue,
                           enabled: !row.host.isEmpty
                               && m.connectingHost == nil) {
                    if let phone = m.discovered.first(where: {
                        $0.host == row.host
                    }) {
                        m.connectDiscovered(phone)
                    }
                }
            }
        } else if row.syncPaired {
            HStack(spacing: 6) {
                PillButton(title: "补投屏", fillWidth: true,
                           color: accentBlue) {
                    m.selectDevice(row)
                    goMethod(.nativeQR)
                }
                disconnectMenu(row)
            }
            if row.syncReachable == false {
                HStack(spacing: 6) {
                    PillButton(title: "重新连接",
                               fillWidth: true,
                               neutral: true) {
                        if let phone = m.pairedPhones.first(where: {
                            $0.phoneHost == row.host
                        }) {
                            m.reconnectPaired(phone)
                        }
                    }
                }
            }
        }
    }

    /// 行内「⋯」菜单：断开投屏/解除配对只在这里，点了先确认。
    func disconnectMenu(_ row: DeviceRow) -> some View {
        Menu {
            Button(role: .destructive) {
                confirmDisconnect = row
            } label: {
                Text(disconnectTitle(row))
            }
        } label: {
            Text("⋯")
                .font(.system(size: 15, weight: .semibold))
                .foregroundColor(subInk)
                .frame(width: 34, height: deviceButtonHeight)
                .background(Color.black.opacity(0.06), in: Capsule())
                .contentShape(Capsule())
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .fixedSize()
        .help("更多操作：\(disconnectTitle(row))")
    }

    func channelDot(label: String, on: Bool) -> some View {
        HStack(spacing: 4) {
            Circle().fill(on ? accentGreen : Color.black.opacity(0.18))
                .frame(width: 7, height: 7)
            Text(label).font(.system(size: 11.5))
                .foregroundColor(on ? ink : subInk).lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
        }
    }
}

/// 热点直连面板：填/粘热点名密码申请加入，失败降级手动引导。
struct HotspotPanel: View {
    @ObservedObject var m: Model
    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            VStack(alignment: .leading, spacing: 2) {
                Text("热点直连 · 投屏 + 同步")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundColor(ink)
                Text("没有路由器时，Mac 直接连手机热点")
                    .font(.system(size: 12)).foregroundColor(subInk)
            }
            Text("1. 手机 TwinLink 点「热点直连」，开热点显示名字和密码。\n2. 把热点名和密码填下面（或复制热点码，粘进「发送到手机」自动填）。\n3. 点加入，系统弹确认框时点「加入」，连上自动扫描手机。")
                .font(.system(size: 12.5)).foregroundColor(subInk)
                .lineSpacing(3)
                .fixedSize(horizontal: false, vertical: true)
            Field(placeholder: "热点名（SSID）", text: $m.hotspotSSID)
            HStack(spacing: 8) {
                Field(placeholder: "热点密码（可不填）",
                      text: $m.hotspotPassword)
                PillButton(title: "粘贴热点码", fixedWidth: deviceButtonWidth, neutral: true) {
                    if let text = NSPasteboard.general.string(forType: .string),
                       let wifi = parseWifiQRCode(text) {
                        m.hotspotSSID = wifi.ssid
                        m.hotspotPassword = wifi.password
                        m.toast("热点名和密码已填好，点「加入热点」。")
                    } else {
                        m.toast("剪贴板里没有热点码。复制手机显示的热点信息后再粘贴，或手填。",
                                ok: false)
                    }
                }
            }
            HStack(spacing: 8) {
                PillButton(title: m.hotspotJoining ? "加入中…" : "加入热点",
                           fillWidth: true, color: accentBlue,
                           enabled: !m.hotspotSSID
                               .trimmingCharacters(in: .whitespaces).isEmpty,
                           busy: m.hotspotJoining) { m.joinHotspot() }
                PillButton(title: "已连上，扫描", fillWidth: true, neutral: true) {
                    m.hotspotStatus = "正在扫描手机…在上面设备列表里点连接。"
                    m.afterHotspotJoined()
                }
                PillButton(title: "Wi-Fi 设置", fillWidth: true, neutral: true) {
                    m.openWifiSettings()
                }
            }
            if !m.hotspotStatus.isEmpty {
                Text(m.hotspotStatus)
                    .font(.system(size: 12)).foregroundColor(accentBlue)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Text("注意：连手机热点期间，Mac 会断开原来的 Wi-Fi，上不了原来的网（手机流量照常消耗）。用完切回原 Wi-Fi 即可。")
                .font(.system(size: 11.5, weight: .medium))
                .foregroundColor(Color.orange)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

/// 伴侣配对：电脑显示二维码，手机 TwinLink 扫码连电脑。
/// 与下面「投屏连接」（无线调试扫码/配对码）区分：这里管通知/剪贴板同步。
struct CompanionPairCard: View {
    @ObservedObject var m: Model
    var body: some View {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    AppIcon(name: "qr", size: 16, color: accentBlue)
                    Text("App 扫码 · 只管同步").font(.system(size: 14.5, weight: .semibold))
                        .foregroundColor(ink)
                    Text("同步")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundColor(accentBlue)
                        .padding(.horizontal, 7).padding(.vertical, 2)
                        .background(accentBlue.opacity(0.12), in: Capsule())
                    Spacer()
                    if m.companionPairRemaining > 0 {
                        Text("剩 \(pairingCountdownText(remainingSeconds: m.companionPairRemaining))")
                            .font(.system(size: 12, weight: .medium,
                                          design: .monospaced))
                            .foregroundColor(accentBlue)
                    }
                }
                Text("手机 TwinLink 扫这里的码，通知、剪贴板就同步到这台电脑。投屏是另一条通道，用「手机原生扫码」补，两边互不影响。")
                    .font(.system(size: 12.5)).foregroundColor(subInk)
                    .fixedSize(horizontal: false, vertical: true)
                if let img = m.companionPairImage {
                    VStack(spacing: 8) {
                        Image(nsImage: img)
                            .resizable()
                            .interpolation(.none)
                            .frame(width: 168, height: 168)
                            .padding(10)
                            .background(Color.white,
                                        in: RoundedRectangle(cornerRadius: 12,
                                                             style: .continuous))
                        if !m.companionPairCode.isEmpty {
                            Text("配对码 \(m.companionPairCode)")
                                .font(.system(size: 17, weight: .semibold,
                                              design: .monospaced))
                                .foregroundColor(ink)
                                .textSelection(.enabled)
                        }
                        Text("1. 手机和 Mac 连同一个 Wi-Fi。\n2. 手机打开 TwinLink，点扫一扫。\n3. 扫上面的码，配对成功这里会提示。码 5 分钟过期、只能用一次。")
                            .font(.system(size: 12.5)).foregroundColor(subInk)
                            .lineSpacing(3)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .frame(maxWidth: .infinity)
                }
                HStack(alignment: .top, spacing: 10) {
                    Text(m.companionPairStatus)
                        .font(.system(size: 12)).foregroundColor(accentBlue)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer()
                    PillButton(title: m.companionPairImage == nil
                               ? "生成配对二维码" : "刷新二维码",
                               color: accentBlue,
                               neutral: m.companionPairImage != nil) {
                        m.refreshCompanionPairing()
                    }
                }
            }
    }
}

/// 通知同步细项（同步清单展开内）：范围分段+白名单，开关只在清单出现一次。
struct SyncNotificationDetail: View {
    @ObservedObject var m: Model
    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 2) {
                ForEach([("all", "全部"), ("code", "只验证码"),
                         ("important", "重要应用")], id: \.0) { mode in
                    Button(action: {
                        m.updateSettings { $0.notificationMode = mode.0 }
                    }) {
                        Text(mode.1)
                            .font(.system(size: 12.5,
                                          weight: m.settings.notificationMode == mode.0
                                          ? .semibold : .regular))
                            .foregroundColor(m.settings.notificationMode == mode.0
                                             ? ink : subInk)
                            .frame(maxWidth: .infinity).padding(.vertical, 5)
                            .background(m.settings.notificationMode == mode.0
                                        ? Color.white : Color.clear, in: Capsule())
                            .shadow(color: m.settings.notificationMode == mode.0
                                    ? Color.black.opacity(0.10) : .clear,
                                    radius: 3, y: 1)
                    }.buttonStyle(PressableStyle())
                }
            }
            .padding(3)
            .background(Color.black.opacity(0.06), in: Capsule())
            if m.settings.notificationMode == "important" {
                SmallToggle(title: "白名单外验证码也同步",
                            isOn: Binding(
                                get: { m.settings.verificationCodeAlways },
                                set: { v in m.updateSettings {
                                    $0.verificationCodeAlways = v } })) {}
                HStack(spacing: 8) {
                    Field(placeholder: "重要应用包名，逗号分隔",
                          text: $m.importantAppsText)
                    PillButton(title: "保存", fixedWidth: deviceButtonWidth,
                               neutral: true) {
                        let apps = parseImportantApps(m.importantAppsText)
                        m.updateSettings { $0.importantApps = apps }
                        m.toast(apps.isEmpty ? "重要应用名单已清空"
                                             : "重要应用已保存：\(apps.count) 个")
                    }
                }
            }
        }
    }
}

/// 剪贴板方向细项（同步清单展开内）。
struct SyncClipboardDetail: View {
    @ObservedObject var m: Model
    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            SmallToggle(title: "剪贴板 电脑 → 手机",
                        isOn: Binding(
                            get: { m.settings.clipboardDesktopToPhone },
                            set: { v in m.updateSettings {
                                $0.clipboardDesktopToPhone = v } })) {}
            SmallToggle(title: "剪贴板 手机 → 电脑",
                        isOn: Binding(
                            get: { m.settings.clipboardPhoneToDesktop },
                            set: { v in m.updateSettings {
                                $0.clipboardPhoneToDesktop = v } })) {}
        }
    }
}

/// 新手引导：首次打开弹窗三步（不在同步页挂入口）；
/// 设置页「重新看引导」可重开。
struct OnboardingView: View {
    @ObservedObject var m: Model
    var onFinish: () -> Void = {}
    @State var step = 0
    var body: some View {
        VStack(spacing: 18) {
            AppIcon(name: onboardingSteps[step].icon, size: 44,
                    color: accentBlue)
                .padding(.top, 8)
            Text(onboardingSteps[step].title)
                .font(.system(size: 19, weight: .bold)).foregroundColor(ink)
            Text(onboardingSteps[step].body)
                .font(.system(size: 13.5)).foregroundColor(subInk)
                .multilineTextAlignment(.center)
                .lineSpacing(4)
                .fixedSize(horizontal: false, vertical: true)
                .frame(minHeight: 96)
            HStack(spacing: 7) {
                ForEach(0..<onboardingSteps.count, id: \.self) { i in
                    Circle()
                        .fill(i == step ? accentBlue : Color.black.opacity(0.15))
                        .frame(width: 8, height: 8)
                }
            }
            HStack {
                Button("跳过") { m.finishOnboarding(); onFinish() }
                    .padding(.horizontal, 10).padding(.vertical, 8)
                    .contentShape(Rectangle())
                    .buttonStyle(PressableStyle())
                    .foregroundColor(subInk)
                    .font(.system(size: 13))
                Spacer()
                if step > 0 {
                    PillButton(title: "上一步", fillWidth: true, color: subInk) { step -= 1 }
                }
                PillButton(title: step == onboardingSteps.count - 1
                           ? "开始使用" : "下一步",
                           fillWidth: true,
                           color: accentBlue) {
                    if step == onboardingSteps.count - 1 {
                        m.finishOnboarding(); onFinish()
                    } else { step += 1 }
                }
            }
        }
        .padding(26)
        .frame(width: 360)
        .background(Color(red: 0.96, green: 0.98, blue: 1.0))
    }
}

// MARK: - 设置页（同步细项 / 投屏 / Agent / 代理）

/// 录屏次级行（投屏页）：中性钮+红点，红色不做整钮。
struct RecordRow: View {
    @ObservedObject var m: Model
    var body: some View {
        Card {
            HStack(spacing: 12) {
                Circle().fill(Color.red.opacity(0.85))
                    .frame(width: 10, height: 10)
                    .frame(width: 36, height: 36)
                    .background(Color.black.opacity(0.05),
                                in: RoundedRectangle(cornerRadius: 9,
                                                     style: .continuous))
                VStack(alignment: .leading, spacing: 2) {
                    Text("录屏").font(.system(size: 15, weight: .medium))
                        .foregroundColor(ink).lineLimit(1)
                    Text(m.recording ? "正在录制，停止后存到桌面"
                         : "录手机画面和声音成 MP4 存桌面")
                        .font(.system(size: 12)).foregroundColor(subInk)
                        .lineLimit(1).truncationMode(.tail)
                }
                .layoutPriority(1)
                Spacer(minLength: 8)
                PillButton(title: m.recording ? "停止" : "录制",
                           fixedWidth: deviceButtonWidth,
                           neutral: true,
                           enabled: m.connected) { m.toggleRecord() }
            }
        }
    }
}

/// 设置页（简约化：默认三行入口 Agent/代理/高级，点开展开；
/// TUN 只留连接诊断一处，这里不重复）。
struct SettingsTab: View {
    @ObservedObject var m: Model
    @Binding var tab: Int
    @State var showAgent = false
    @State var showProxy = false
    @State var showAdvanced = false
    @State var showLog = false
    @State var confirmDisconnectAll = false
    var body: some View {
        VStack(spacing: 12) {
            FoldCard(title: "Agent",
                     subtitle: m.agentServiceRunning
                         ? "已接入 · 复制一句话发给 Agent 操作手机"
                         : "未接入 · 让 Agent 操作手机",
                     icon: "sparkles",
                     expanded: $showAgent) {
                AgentCard(m: m)
            }
            FoldCard(title: "代理",
                     subtitle: m.proxyConfig.enabled
                         ? "已开启 · 只影响 TwinLink 自己的联网"
                         : "已关闭 · 全部直连",
                     icon: "network",
                     expanded: $showProxy) {
                ProxySettingsCard(m: m)
            }
            FoldCard(title: "高级",
                     subtitle: "重新看引导、重新连接、全部断开、操作记录",
                     icon: "wrench",
                     expanded: $showAdvanced) {
                VStack(alignment: .leading, spacing: 10) {
                    ActionRow(icon: "book-open", iconColor: subInk,
                              title: "重新看引导",
                              subtitle: "再看一遍三步引导：连接、投屏、发送与同步",
                              buttonTitle: "打开",
                              neutralButton: true) {
                        m.showOnboarding = true
                    }
                    ActionRow(icon: "refresh", iconColor: subInk,
                              title: "重新连接",
                              subtitle: "扫描并恢复两条通道",
                              buttonTitle: "重新连接",
                              neutralButton: true) {
                        m.reconnectAll()
                    }
                    ActionRow(icon: "x", iconColor: subInk,
                              title: "全部断开投屏",
                              subtitle: "同步配对记录保留",
                              buttonTitle: "断开",
                              neutralButton: true) {
                        confirmDisconnectAll = true
                    }
                    DisclosureGroup(isExpanded: $showLog) {
                        ScrollView(showsIndicators: false) {
                            Text(m.logText.isEmpty ? "操作记录会显示在这里。"
                                                   : m.logText)
                                .font(.system(size: 12, design: .monospaced))
                                .foregroundColor(ink.opacity(0.8))
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .textSelection(.enabled)
                        }
                        .frame(height: 220)
                        .padding(.top, 6)
                    } label: {
                        Text("操作记录")
                            .font(.system(size: 12.5, weight: .medium))
                            .foregroundColor(ink).lineLimit(1)
                    }
                    Text(m.receiverStatus)
                        .font(.system(size: 11.5)).foregroundColor(subInk)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
        .confirmationDialog("全部断开投屏？",
                            isPresented: $confirmDisconnectAll,
                            titleVisibility: .visible) {
            Button("全部断开投屏", role: .destructive) {
                m.disconnectAll()
            }
            Button("取消", role: .cancel) {}
        } message: {
            Text("停掉全部投屏并断开投屏连接，同步配对记录保留。之后点「重新连接」或重新扫码就能恢复。")
        }
        .onAppear {
            m.refreshProxy()
            m.loadProxyPasswordFromKeychain()
            m.refreshAgentAccess()
        }
    }
}

/// 用户可配置代理（设置页）：只影响 TwinLink 联网，不改系统代理。
struct ProxySettingsCard: View {
    @ObservedObject var m: Model
    @State var newBypass = ""
    @State var confirmSystemWrite = false
    @State var showSystemProxy = false

    var body: some View {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    Text("启用代理（只影响 TwinLink，不改系统代理）")
                        .font(.system(size: 13)).foregroundColor(ink)
                        .lineLimit(1).truncationMode(.tail)
                    Spacer(minLength: 8)
                    Toggle("", isOn: Binding(
                        get: { m.proxyConfig.enabled },
                        set: { v in
                            m.proxyConfig.enabled = v
                            m.persistProxyConfig()
                            m.toast(v ? "TwinLink 代理已开（局域网仍直连）"
                                      : "TwinLink 代理已关，全部直连")
                        }))
                        .toggleStyle(.switch).controlSize(.small).labelsHidden()
                }

                if let candidate = m.systemProxyCandidate,
                   !(m.proxyConfig.enabled
                     && m.proxyConfig.host == candidate.host
                     && m.proxyConfig.port == candidate.port) {
                    HStack(alignment: .top, spacing: 8) {
                        AppIcon(name: "info", size: 14, color: accentBlue)
                        Text("检测到系统代理 \(candidate.host):\(candidate.port)（\(candidate.type == "socks5" ? "SOCKS5" : "HTTP")），要用到 TwinLink 里吗？")
                            .font(.system(size: 12)).foregroundColor(ink)
                            .fixedSize(horizontal: false, vertical: true)
                        Spacer()
                        PillButton(title: "一键导入", fixedWidth: deviceButtonWidth, neutral: true) {
                            m.importSystemProxy()
                        }
                    }
                    .padding(10)
                    .background(accentBlue.opacity(0.08),
                                in: RoundedRectangle(cornerRadius: 10,
                                                     style: .continuous))
                }

                if m.proxyConfig.enabled {
                    HStack(spacing: 2) {
                        ForEach([("http", "HTTP"), ("socks5", "SOCKS5")],
                                id: \.0) { item in
                            Button(action: {
                                m.proxyConfig.type = item.0
                                m.persistProxyConfig()
                            }) {
                                Text(item.1)
                                    .font(.system(size: 12.5,
                                                  weight: m.proxyConfig.type == item.0
                                                  ? .semibold : .regular))
                                    .foregroundColor(m.proxyConfig.type == item.0
                                                     ? ink : subInk)
                                    .frame(maxWidth: .infinity).padding(.vertical, 5)
                                    .background(m.proxyConfig.type == item.0
                                                ? Color.white : Color.clear,
                                                in: Capsule())
                            }.buttonStyle(PressableStyle())
                        }
                    }
                    .padding(3)
                    .background(Color.black.opacity(0.06), in: Capsule())

                    HStack(spacing: 8) {
                        Field(placeholder: "代理地址",
                              text: Binding(
                                get: { m.proxyConfig.host },
                                set: { m.proxyConfig.host = $0
                                       m.persistProxyConfig() }))
                        Field(placeholder: "端口",
                              text: Binding(
                                get: { String(m.proxyConfig.port) },
                                set: { m.proxyConfig.port = Int($0) ?? 0
                                       m.persistProxyConfig() }))
                            .frame(width: 90)
                    }
                    HStack(spacing: 8) {
                        Field(placeholder: "账号（可不填）",
                              text: Binding(
                                get: { m.proxyConfig.username },
                                set: { m.proxyConfig.username = $0
                                       m.persistProxyConfig() }))
                        SecureField("密码（可不填）",
                                    text: Binding(
                                        get: { m.proxyPassword },
                                        set: { m.proxyPassword = $0
                                               m.saveProxyPasswordToKeychain() }))
                            .textFieldStyle(.plain)
                            .frame(minWidth: 0, maxWidth: .infinity)
                            .font(.system(size: 13)).foregroundColor(ink)
                            .padding(.horizontal, 12).padding(.vertical, 8)
                            .background(Color.white.opacity(0.75), in: Capsule())
                            .overlay(Capsule()
                                .stroke(Color.black.opacity(0.08), lineWidth: 1))
                    }
                    if let problem = m.proxyConfig.problem {
                        Text(problem)
                            .font(.system(size: 12))
                            .foregroundColor(Color.red.opacity(0.85))
                    }
                    HStack(spacing: 8) {
                        PillButton(title: m.proxyTesting ? "测试中…" : "测试代理",
                                   fixedWidth: deviceButtonWidth,
                                   color: accentBlue, busy: m.proxyTesting) {
                            m.testProxy()
                        }
                        if !m.proxyTestStatus.isEmpty {
                            Text(m.proxyTestStatus)
                                .font(.system(size: 12)).foregroundColor(accentBlue)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        Spacer()
                    }

                    Text("绕过列表（这些地址直连，不走代理；局域网默认直连，保证连手机不受影响）")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundColor(ink)
                        .fixedSize(horizontal: false, vertical: true)
                    ForEach(m.proxyConfig.bypass, id: \.self) { rule in
                        HStack(spacing: 8) {
                            Text(rule)
                                .font(.system(size: 12, design: .monospaced))
                                .foregroundColor(ink)
                            Spacer()
                            Button(action: {
                                m.proxyConfig.bypass.removeAll { $0 == rule }
                                m.persistProxyConfig()
                            }) {
                                AppIcon(name: "minus-circle", size: 14,
                                        color: Color.red.opacity(0.7))
                            }.buttonStyle(PressableStyle())
                        }
                    }
                    HStack(spacing: 8) {
                        Field(placeholder: "加一条绕过规则",
                              text: $newBypass)
                        PillButton(title: "添加", fixedWidth: deviceButtonWidth, neutral: true,
                                   enabled: !newBypass
                                       .trimmingCharacters(in: .whitespaces)
                                       .isEmpty) {
                            let rule = newBypass
                                .trimmingCharacters(in: .whitespaces)
                            if !m.proxyConfig.bypass.contains(rule) {
                                m.proxyConfig.bypass.append(rule)
                                m.persistProxyConfig()
                            }
                            newBypass = ""
                        }
                    }
                } else {
                    Text("默认关着，TwinLink 全部直连。开了代理软件、想让 TwinLink 也走代理时再打开；局域网连手机始终直连。")
                        .font(.system(size: 12)).foregroundColor(subInk)
                        .fixedSize(horizontal: false, vertical: true)
                    if !m.proxyTestStatus.isEmpty {
                        Text(m.proxyTestStatus)
                            .font(.system(size: 12)).foregroundColor(accentBlue)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }

                DisclosureGroup(isExpanded: $showSystemProxy) {
                    VStack(alignment: .leading, spacing: 8) {
                        HStack(spacing: 7) {
                            AppIcon(name: m.proxyOn ? "check" : "circle",
                                    size: 14,
                                    color: m.proxyOn ? accentBlue : subInk)
                            Text("系统代理：\(m.proxyDesc)")
                                .font(.system(size: 12.5)).foregroundColor(ink)
                        }
                        HStack(spacing: 7) {
                            AppIcon(name: m.bypassOK ? "check" : "alert",
                                    size: 14,
                                    color: m.bypassOK ? accentGreen
                                                 : Color.orange)
                            Text(m.bypassOK ? "系统代理绕过列表已含局域网段"
                                            : "系统代理绕过列表缺 \(m.bypassMissing.joined(separator: "、"))")
                                .font(.system(size: 12.5)).foregroundColor(ink)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        Text("把局域网直连写入系统代理：只往系统绕过列表加局域网段，不动系统代理开关和地址。开着代理软件时，这一步能避免连不上手机。")
                            .font(.system(size: 11.5)).foregroundColor(subInk)
                            .fixedSize(horizontal: false, vertical: true)
                        HStack(spacing: 8) {
                            PillButton(title: "写入系统代理（局域网直连）",
                                       neutral: true,
                                       enabled: !m.bypassOK,
                                       busy: m.busyTasks["bypass"] != nil) {
                                confirmSystemWrite = true
                            }
                            Button(action: { m.refreshProxy() }) {
                                AppIcon(name: "refresh", size: 12,
                                        color: subInk)
                            }.buttonStyle(PressableStyle())
                            Spacer()
                        }
                        if !m.proxyStatus.isEmpty {
                            Text(m.proxyStatus)
                                .font(.system(size: 12)).foregroundColor(accentBlue)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    .padding(.top, 8)
                } label: {
                    Text("系统代理（改系统设置，单独确认）")
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundColor(ink)
                }
                Text("代理开着 TUN 还连不上手机？去「连接」页的连接诊断里复制局域网直连规则。")
                    .font(.system(size: 11.5)).foregroundColor(subInk)
                    .fixedSize(horizontal: false, vertical: true)
            }
        .confirmationDialog("把局域网直连写入系统代理？",
                            isPresented: $confirmSystemWrite,
                            titleVisibility: .visible) {
            Button("写入") { m.applyLanBypass() }
            Button("取消", role: .cancel) {}
        } message: {
            Text("只往 macOS 系统代理的绕过列表里加局域网段（192.168/10/172.16 等），不动代理开关和地址。之后局域网连手机走直连，不影响代理上网。")
        }
    }
}

/// TUN 必开场景：直连规则一键复制 + 小白步骤。
/// 只在连接页诊断折叠里出现一处；规则文本与步骤来自 PureLogic。
struct TunGuideView: View {
    @ObservedObject var m: Model
    @State var showSteps = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("代理开着 TUN 还连不上手机？不用关 TUN")
                .font(.system(size: 13, weight: .semibold))
                .foregroundColor(ink)
            Text("TUN/虚拟网卡会把局域网连接绕走，系统代理绕过列表管不住它。修法是给代理软件加局域网直连规则：点下面对应你软件的按钮复制，粘到规则最前面，保存并重载，再点「重新检测」扫到手机就是通了。")
                .font(.system(size: 12)).foregroundColor(subInk)
                .fixedSize(horizontal: false, vertical: true)
            LazyVGrid(columns: [GridItem(.flexible(), spacing: 8),
                                GridItem(.flexible(), spacing: 8)],
                      spacing: 8) {
                ForEach(LAN_RULE_FORMATS, id: \.label) { format in
                    PillButton(title: format.label, fillWidth: true,
                               neutral: true) {
                        m.copyLanRules(label: format.label, text: format.text)
                    }
                }
                PillButton(title: m.diagRunning ? "检测中" : "重新检测",
                           fillWidth: true,
                           neutral: true, enabled: !m.diagRunning) {
                    m.runDiagnostics()
                }
            }
            DisclosureGroup(isExpanded: $showSteps) {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(TUN_GUIDE_STEPS, id: \.self) { step in
                        Text(step)
                            .font(.system(size: 12)).foregroundColor(subInk)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .padding(.top, 6)
            } label: {
                Text("一步步照着做（点哪里、粘到哪、怎么验证）")
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundColor(ink)
            }
        }
    }
}
