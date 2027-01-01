# TwinLink 双生（Windows 版）

手机与电脑，像双生一样默契。TwinLink 把 Android 手机与 Windows 电脑连成一对：
投屏操控、录屏、文件与相册传输、应用启动、快捷控制，还能一键生成让 AI Agent 操作手机的指令。

> 本项目原名「手机助手」，现定名 **TwinLink（中文副标题「双生」）**。本目录是 Windows 版源码，
> 与 macOS 版功能对齐、视觉同源（浅色磨玻璃竖窗、中文界面）。

## 功能

- **六种连接**（连接页）：扫描手机大卡主入口（附近发现+adb 设备合并列表，投屏●/同步●
  两通道分别标）+ 宫格五种——手机原生扫码（投屏）、App 扫码（同步）、输入投屏码
  （附同步备选码）、USB 插线、热点直连（输热点名密码经 netsh 加入，系统可能弹确认，
  连热点期间原 Wi-Fi 不可用，界面明说）；自动重连上次设备，失败给原因+下一步+换路。
- **设备页瘦身 + 设置页**：设备页只留设备卡（双通道状态）、投屏主按钮（录屏/画质/熄屏
  进投屏设置）、常用功能一行（文件/截图/应用，其余进更多）、通知+剪贴板两总开关；
  同步细项、Agent、代理、工具路径进设置页。
- **发送到手机**：统一发送框粘贴/拖入自动判断——链接进手机浏览器、文字进剪贴板、
  图片进相册、文件进 Download、二维码图识别跳转；回执分已收到/已打开/不在线暂存
  （暂存连上自动补发）。
- **投屏与录屏**：窗口形态自选并记住——自建一体窗（默认）画面与控制同一扇窗：后端自己拉随包
  scrcpy-server（5.1，官方包内文件，见 THIRD_PARTY_NOTICES）推 H.264 帧与 Opus 音频包，
  窗内 WebCodecs 解码播放（舞台右上角可静音，安卓 11 以上；音频失败不影响画面），
  右侧 36 无边框图标栏+底部三键，可点画面/滚轮/键盘操作手机，截图取帧、录屏窗内分流存桌面
  （WebM，无声音）；原生窗口为纯 scrcpy 窗不加控件，录屏含声音存桌面。画质流畅（默认，低延迟）/
  均衡/清晰三档，熄屏投屏、保持常亮、剪贴板同步开关（改设置自动重启画面）。
- **快捷控制栏**：返回/主页/多任务/音量/电源/旋转、找手机震动响铃（可停止）、发链接到手机打开、
  发文字经剪贴板同步粘贴。
- **应用列表**：图标网格（首字彩色占位）+ 搜索，点图标在手机打开；常用应用中文名映射。
- **文件管理**：目录浏览（Download/DCIM/Pictures/Documents 快捷入口）、多选、取到电脑、
  删除（确认弹窗）、重命名、新建文件夹、搜索、日期大小；拖文件进窗口传到手机，拖 APK 自动安装。
- **相册**：按日期分组、缩略图、多选批量导出到下载文件夹。
- **代理（设置页）**：用户可配置 HTTP/SOCKS5（开关/地址端口/账号密码/直连列表可增删/
  测试连接真握手/检测到系统代理一键导入），默认关，只影响 TwinLink 联网不改系统代理，
  局域网默认直连；密码存 Windows 凭据管理器不落明文。改系统代理单独按钮弹确认。
  另有一键「局域网直连」补系统绕过列表与连接诊断。
- **Agent 入口（设置页）**：大按钮「复制给 Agent 的一句话」（装 skill+确认手机在线），
  MCP 配置/API 地址/token 收进高级折叠并附人话解释，状态说人话。
- **工具路径可配置**：安装包随包带 scrcpy + adb，也可在设置页指定自己的 exe 路径。
- **按钮反馈**：按下态、执行中转圈防重复、成功/失败提示带原因与下一步、长任务进度条。
- **手机 App 下载/安装（可选）**：连接页「手机 App（可选）」卡片——投屏通道已通时
  一键推送安装随包 APK（`resources/companion/TwinLink-companion.apk`，Rust 跑
  `adb install -r`）为主，下载二维码兜底（手机扫码自装）；二维码链接是统一配置项
  （卡片里可改，默认占位 `https://twinlink.example.com/download`，官网待定、仓库未
  上传，占位时界面明说扫码暂时下不到）。首次引导第四步可选装 App，可跳过，
  不装不影响投屏。随包 APK 由 `scripts/fetch-tools.ps1` 从仓库根安卓构建产物刷新。

## 技术选型

**Tauri 2 + TypeScript（无前端框架）+ 薄 Rust 后端。**

- 体积小：安装包约十几 MB（大头是随包 scrcpy），远小于 Electron 的上百 MB；用系统 WebView2，
  Win10/11 基本自带，缺失时安装器自动引导下载。
- 好维护：全部业务逻辑（adb 命令拼接、输出解析、连接状态机、代理诊断、Agent 指令）是
  `src/lib/` 下的纯 TypeScript 函数，有单元测试；Rust 后端只做跑命令、管 scrcpy 进程、
  解析工具路径这类前端做不了的事，且外部程序有白名单校验。
- 开源友好：MIT 许可证；随包第三方工具许可证见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
- 代价：Windows 包需要在 Windows 上构建（或用 GitHub Actions 的 windows runner，见下）；
  Linux 上无法交叉打出可用的 Tauri Windows 安装包（缺 MSVC/WebView2 工具链），
  本仓库用 CI 出包，不为「本地能打」牺牲结构。

## 目录结构

```
windows/
├── src/
│   ├── main.ts            # 入口
│   ├── app.ts             # 界面编排：状态、渲染、把动作翻译成 adb/scrcpy 调用
│   ├── styles.css         # 磨玻璃竖窗样式
│   ├── lib/               # 纯逻辑（可单测，无副作用）
│   │   ├── adb.ts         #   adb 命令拼接与输出解析
│   │   ├── connection.ts  #   连接状态机（reducer）
│   │   ├── mirror.ts      #   scrcpy 投屏/录屏参数
│   │   ├── qr.ts          #   无线调试配对二维码
│   │   ├── proxy.ts       #   系统代理解析、局域网直连、诊断
│   │   ├── agent.ts       #   Agent 指令生成
│   │   ├── apps.ts        #   应用名映射与列表组装
│   │   ├── format.ts      #   格式化、相册分组
│   │   ├── settings.ts    #   设置持久化（防御式解析）
│   │   ├── bridge.ts      #   与 Rust 后端的桥（副作用收口，含浏览器预览 mock）
│   │   └── types.ts       #   共享类型
│   └── ui/dom.ts          # 极简 DOM 构建与弹窗
├── tests/                 # Vitest 单元测试
├── src-tauri/             # Rust 后端与打包配置
│   ├── src/lib.rs         #   工具解析、命令执行、scrcpy 进程管理
│   ├── tauri.conf.json    #   产品名 TwinLink、标识 com.twinlink.desktop、NSIS/MSI
│   ├── capabilities/      #   权限（不开 shell 插件，命令走后端白名单）
│   ├── icons/             #   双屏呼应图标
│   └── resources/tools/   #   随包 scrcpy/adb（构建前下载，不入库）
├── scripts/fetch-tools.ps1  # 下载并校验随包 scrcpy/adb（钉版本+SHA-256）
└── .github/workflows/     # CI：windows runner 跑测试并出 NSIS/MSI
```

## 开发

前置：Node 22+、Rust stable（`rustup`）、Windows 上还需 WebView2 运行时（Win10/11 多数自带）
与 MSVC 构建工具（Tauri 官方前置条件）。

```powershell
npm ci
./scripts/fetch-tools.ps1   # 下载随包 scrcpy/adb（校验 SHA-256）
npm run tauri dev          # 开发运行
```

只调界面时可 `npm run dev` 后在浏览器打开（bridge 走 mock 数据，不碰真设备）。

## 测试

```powershell
npm run typecheck   # TypeScript 严格模式
npm run lint        # ESLint
npm test            # Vitest 单元测试（状态机/命令拼接/解析/二维码/Agent/代理/设置）
cd src-tauri; cargo test   # Rust 单元测试（命令白名单等）
```

## 打包

```powershell
./scripts/fetch-tools.ps1
npm run tauri build
# 产物：src-tauri/target/release/bundle/nsis/*.exe 与 msi/*.msi
```

CI（`.github/workflows/build-windows.yml`）在 windows runner 上依次跑
typecheck → lint → 单测 → 下载随包工具 → cargo test → 打包，并上传安装包为 artifact。
注：该文件随源码放在 `windows/.github/workflows/`；正式建仓时若仓库根不是 `windows/`，
请移到仓库根 `.github/workflows/`（文件内已注明）。

## 随包工具与许可证

- 本体 MIT（见 LICENSE）。
- scrcpy 5.1（Apache-2.0）与随其分发的 adb（Android SDK 条款，源码 Apache-2.0 为主）：
  来源、版本、SHA-256 与分发方式见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
  二进制不入库，构建时由 `scripts/fetch-tools.ps1` 从官方发布页下载并强制校验哈希。

## 已知限制

- 代理「一键局域网直连」只改当前用户注册表绕过列表并通知 WinInet 刷新；若代理软件
  接管了系统代理设置，它可能覆盖此修改，请在其设置里开启局域网直连。
- 相册只查 `DCIM/Camera` 与 `Pictures/Screenshots`，最多显示最近 300 项，缩略图拉前 48 张。
- 找手机优先走伴侣协议 /v1/ring：手机闹钟通道真播放铃声（静音也出声，30 秒自动停）；未配对同步时才退回 adb 震动+调音量兜底（无铃声，界面会如实说明）。

## 体验对齐（与 Mac/Web 同步）

- **自动发现连接**：mDNS 浏览 `_twinlink._tcp`（Rust 自实现组播查询，Windows 无内置
  dns-sd），发现列表点「连接」发 `POST 手机:49322/v1/connect-request` 等手机确认
  （200 存 token / 403 拒绝 / 408 超时）；防火墙或 AP 隔离发现不到时手动输入手机 IP，
  走同一协议。扫码/配对码/USB 保留。
- **同步设置**：剪贴板电脑→手机、手机→电脑、通知同步与模式（全部/仅验证码/仅重要应用）
  四端统一 `GET/POST /v1/settings`（需 token），改动推送对方并持久化；桌面监听 49321
  供手机回连。关掉的方向不发送/不应用，通知关或被过滤不弹。scrcpy 剪贴板只有双向
  总闸：单向开时关 autosync、开的方向走伴侣通道 `/v1/clipboard`。
- **多设备**：上限 4 台，列表切换，每台独立投屏（`scrcpy -s` 分进程）；状态常驻条显示
  电量/延迟，断线退避自动重连，已配对开机自动连。
- **投屏一体窗口（第六批）**：投屏时一扇自建窗口式面板（无折叠）：标题栏
  （⋮⋮ 手柄+设备名+状态+停投屏 ■，整栏拖动、双击回默认位、按设备记位置）+
  舞台区（画面在 scrcpy 投屏窗口）+ 侧边图标工具（音量/电源/旋转/截图/录屏/
  全屏/粘贴，只图标等距竖排、悬停出名称）+ 底部导航三键 ≡⌂↩ 等宽居中。
  画质默认流畅档低延迟（1024·2M·30fps·`--video-buffer 0`），均衡/清晰可选。
  快捷键 Esc/H/M/↑↓/P/R/S/F（打字时不触发）。
- **设备去重（第五批）**：已有同名设备连上时，隐藏同名未连接旧广播/离线行，
  扫描与设备列表只显示一台（配对记录不删，断开后回来）。
- **传图完整性（第五批）**：空文件（0 字节）发送前拦截不落盘；push 后查手机端
  字节数与源大小对账，对不上删残文件自动重试（最多 3 次），最终失败也清理，
  相册不留 0 字节坏图。
- **Toast**：截图/传文件/装 APK/发剪贴板/连接等成功失败小提示（最多同屏 3 条，
  验证码通知可一键复制）。
- **粘贴二维码**：「粘贴二维码/链接」按钮、Ctrl+V、拖图片进窗口：本地能解码
  （BarcodeDetector，WebView2 是否支持取决于系统）就直接手机打开链接，解不出传手机
  相册 `Pictures/TwinLink` 长按识别；链接文本直接手机打开。剪贴板图片经 Tauri
  readImage 取 RGBA 后本地编码 PNG。
- **首次三步引导**：首次打开展示，可跳过，同步设置卡里可重看。

真机未测：以上伴侣协议按四端约定实现并以假手机/单测验证，真实手机确认弹窗、
mDNS 在真实局域网的可见性、通知/剪贴板推送需真机联调后确认。
- **手机扫码连电脑**：连接区展示配对二维码，JSON 为
  `{"app":"twinlink","v":1,"role":"desktop","name","host","port":49321,"code":"6位"}`；
  手机扫后 `POST 电脑:49321/v1/pair {code,phoneName,phoneHost,phonePort}`，
  成功 200 `{token,desktopName}`，失败 401（码不对/过期/已用/失败 5 次作废）/
  403（非局域网/配对满 4 台）。码 5 分钟一次性，过期自动刷新，也可手动刷新。
- 同步设置含 `verificationCodeAlways`（默认开）：白名单模式下验证码通知始终放行，
  同步设置卡可关。
