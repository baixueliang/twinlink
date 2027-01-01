# TwinLink 双生

<p align="center"><img src="docs/icons/twinlink-icon.png" width="128" alt="TwinLink 图标" /></p>

手机与电脑，近在咫尺。TwinLink 是安卓手机与 Mac / Windows 电脑的协同工具：投屏操控、文件传输、通知与剪贴板同步。界面以 macOS 版为标准，四端（macOS / Windows / 本地网页 / 安卓伴侣）同一套设计语言，简单好看、不繁重。

> 当前为私有仓库阶段：功能已在真机（vivo 安卓 + Mac + Windows）多轮回归，公开前仍在打磨。暂不做互联网远程中转；远程需求可用 Tailscale 等组网工具平替，切勿把 adb 端口映射到公网。

## 截图

| macOS 连接 | macOS 发送 |
|---|---|
| ![macOS 连接](docs/images/macos-connect.png) | ![macOS 发送](docs/images/macos-send.png) |

| Windows 一体投屏 | 网页一体投屏 | 安卓伴侣 |
|---|---|---|
| ![Windows 一体投屏](docs/images/windows-mirror.png) | ![网页一体投屏](docs/images/web-mirror.png) | ![安卓伴侣](docs/images/android.png) |

## 功能

- **投屏操控**：基于 scrcpy。**自建一体窗口**（画面 + 右侧无边框图标栏 + 底部三键同窗，Mac 走 VideoToolbox 硬解、Windows/网页走 WebCodecs 解码）与**原生窗口**（纯 scrcpy、不加组件栏）由用户自选并记住；录屏、截图取帧、熄屏投屏、保持常亮、画质三档（流畅/均衡/清晰）、音量分组、两指滑动归一化
- **六种连接**：扫描手机（自动发现）、手机原生扫码、App 扫码、输入投屏码、USB、热点直连；双通道（投屏 adb + 同步伴侣）状态分开显示、同一台手机多广播自动去重只显示一台、断开自动重连（退避上限 120 秒）、二维码/同步码过期自动刷新
- **发送到手机**：一个发送框粘贴或拖入任何内容自动判断——链接在手机打开、文字进剪贴板、图片进相册、文件进 Download、APK 自动安装；粘贴图片/文件同样支持（⌘V / Ctrl+V）
- **文件与应用**：文件管理（多选/删除/重命名/新建/搜索）、相册按日期批量导出、应用列表点图标启动、一键推送安装安卓伴侣
- **同步**：通知同步到电脑（验证码突出显示、可按应用筛选）、剪贴板双向、找手机响铃；同步配对需手机端确认，未确认不放行
- **代理诊断**：显示系统代理/TUN 状态、一键局域网直连规则、连接诊断逐项提示（不用关代理）
- **Agent 接入**：本地协议（HTTP/CLI/MCP）+ 一句话装 skill，让 AI Agent 按协议操作手机；拟人化点击滑动、危险操作需确认。见 [docs/agent-protocol.md](docs/agent-protocol.md)
- **安卓伴侣**：四 tab（连接/发送/同步/设置），扫码连电脑、通知/剪贴板同步、文件快传、保活状态

## 仓库结构

| 目录 | 内容 | 技术 |
|---|---|---|
| `macos/` | macOS 版（SwiftUI 原生，adb/scrcpy 等随包）+ 伴侣接收端参考实现 | SwiftUI / Python 标准库 |
| `windows/` | Windows 版（Tauri UI，一体投屏 WebCodecs） | Tauri 2 + TypeScript + Rust |
| `web/` | 本地网页版（默认只绑 127.0.0.1，局域网需访问码） | Node 标准库 + TypeScript |
| `android/` | 安卓伴侣 App（`com.twinlink.companion`） | Kotlin 原生 |
| `agent/` + `skills/` | Agent 本地协议（HTTP/CLI/MCP）+ twinlink skill | Node 标准库（零依赖） |
| `docs/` | 伴侣协议、连接设计、UI 标准、真机测试清单 | — |
| `website/` | 官网下载页（零依赖静态单页） | HTML/CSS |
| `tests/` | 假 adb/scrcpy（`mock-adb/`）+ 长稳脚本（`soak/`） | Node 标准库 |
| `.github/workflows/` | CI（测试 + Windows 打包等） | GitHub Actions |

## 构建

- macOS：见 [macos/README.md](macos/README.md)
- Windows：见 [windows/README.md](windows/README.md)（Node 22 + Rust，`npm ci && npm run tauri build`，或走 CI 出包；随包工具构建前下载校验，见 `windows/THIRD_PARTY_NOTICES.md`）
- Android：见 [android/README.md](android/README.md)（`./gradlew assembleDebug`）
- 本地网页版：见 [web/README.md](web/README.md)（`cd web && npm install && npm run build && node server/index.mjs`，浏览器打开 http://127.0.0.1:8765/）
- 伴侣协议：[docs/protocol.md](docs/protocol.md)（局域网 HTTP + 配对码/token 鉴权，仅私网）

## 测试

各端单测与真机清单见各目录 README 与 [docs/真机测试清单.md](docs/真机测试清单.md)。代理 TUN 必开还连不上手机：[docs/tun-guide.md](docs/tun-guide.md)。

长稳（soak）：`node tests/soak/soak.mjs --quick` 约 60 秒冒烟，
`--minutes 30` 跑真长稳（连接重连/投屏起停/发送/同步 ping/内存与进程
泄漏，假工具 + 真后端）。说明与真机长稳未验项见
[tests/soak/README.md](tests/soak/README.md)。

## 官网

静态下载页在 [website/index.html](website/index.html)（零依赖单页，
截图引用 `docs/images/`，下载按钮指向 GitHub Releases 占位）。
本地预览从仓库根起服务（相对路径引用 `docs/`，不能只 serve website 目录）：

```bash
python3 -m http.server 8766   # 仓库根目录执行
# 浏览器打开 http://127.0.0.1:8766/website/
```

GitHub Pages 免费部署（待仓库公开建仓后，老板操作一次即可）：

1. 仓库推上 GitHub 后，进仓库 **Settings → Pages**。
2. **Build and deployment → Source** 选 **Deploy from a branch**，
   Branch 选 `main`、目录选 `/ (root)`，保存。
   （选 root 是因为官网页在 `website/` 且引用 `docs/images/` 截图；
   Pages 会把整个仓库当静态站，官网地址为
   `https://<用户名>.github.io/<仓库名>/website/`。）
3. 把 `website/index.html` 里 5 处下载占位 `OWNER/REPO` 换成真实
   仓库名，提交推送，Pages 自动更新。
4. 各端安装包发到仓库 **Releases**，官网下载按钮即指向最新版；
   想要根路径就是官网，可再加一个根 `index.html` 跳转到 `website/`
   （或绑定自定义域名，Pages 设置里填域名 + DNS 加 CNAME，免费）。

## 已知限制

- 同步与投屏是两条独立通道：投屏配对恢复不等于同步恢复，同步需手机 TwinLink App 扫同步码重新配对
- 网页版局域网 http 非安全上下文时浏览器不开放 WebCodecs，一体投屏会提示改用 localhost 或原生模式
- 自建投屏含手机声音（安卓 11 以上；舞台/侧栏可静音，音频失败不影响画面；
  自建录屏仍无声音，原生模式录屏含声音）；双端同时投同一台手机会互抢画面
- 互联网远程中转暂不做

## 第三方组件与许可证

- [scrcpy](https://github.com/Genymobile/scrcpy)：Apache-2.0，投屏内核
- adb：Android SDK Platform-Tools，遵循 Android SDK 条款；随包分发方式见各端说明
- ZXing core（安卓二维码）：Apache-2.0
- 界面图标：[Iconoir](https://iconoir.com)（MIT）为主，缺失图标由 Lucide（ISC）补位，见 [docs/icon-mapping.md](docs/icon-mapping.md)

本项目许可证见 [LICENSE](LICENSE)（MIT）。
