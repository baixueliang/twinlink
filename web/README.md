# TwinLink 双生 — 本地网页版

## 前端

前端源自 `windows/src` 复用：界面、样式（磨玻璃竖窗、中文大按钮）与 Windows 版
保持一致，只改 bridge 层与必要的平台差异，差异处在代码里有「网页版」注释：

- `src/lib/bridge.ts` 由 Tauri invoke 改为 fetch 本地服务的 `/api/*` 接口，
  导出签名与 Windows 版一致，另加 `proxyState` / `applyLanBypass` / `uploadFile`。
  页面 URL 带 `?token=` 时存入 sessionStorage 并从地址栏抹掉，之后所有 API
  请求带 `x-twinlink-token` 头；缩略图等 `<img>` 场景在 URL 里带 token 参数。
- 代理区不再在前端跑 `reg.exe`，改走后端 `/api/proxy` 与
  `/api/proxy/lan-bypass`（macOS / Windows 由后端按平台处理），诊断逻辑复用
  `lib/proxy` 纯函数。用户可配置代理走 `/api/user-proxy*`（后端
  `server/user-proxy.mjs`）：默认关、只影响 TwinLink 联网、局域网默认直连，
  密码存后端本地配置文件（0600）不回前端，测试连接真握手，
  改系统代理单独接口+前端确认。热点直连网页版只图文引导手动连、连上自动扫描
  （浏览器不能切换系统 Wi-Fi）。连接区六种、设备页瘦身、设置页、统一发送框
  与 Windows 版同步。
- 拖放改浏览器 `dragover` / `drop` 事件：文件逐个 `POST /api/upload` 后，
  把服务器路径交给与选文件相同的入口；选文件用隐藏的 `input[type=file]`。
- 路径拼接按后端 `/api/dirs` 返回的路径风格选分隔符（`\` 或 `/`），
  文案改中性说法；`#app` 按 Windows 版窗口宽 420px 居中，保持竖窗现状。

### 前端启动与构建

```bash
cd web
npm install
npm run build      # tsc --noEmit + vite build，产物在 dist/，由本地服务托管
npm run dev        # Vite 开发服务器；本地服务在别的端口时设
                   # TWINLINK_API=http://127.0.0.1:<端口> 把 /api 代理过去
npm run typecheck  # tsc --noEmit
npm run lint       # eslint（只查前端 src/tests 与配置文件，不查 server/）
npm test           # vitest：windows/tests 纯逻辑测试复用 + bridge HTTP 单测
```

正常使用不需要单独起前端：先构建，再启动本地服务（见后端章节），
用服务给出的带 `?token=` 的地址打开页面即可。`dist/` 与 `node_modules/`
不进仓库（见 `.gitignore`）。

## 后端

本机跑一个本地服务，浏览器打开界面，服务调用本机的 adb/scrcpy。
选型：**纯 Node ESM JavaScript（`server/*.mjs`）+ Node 标准库，零运行时依赖、
零构建**——后端不需要 `npm install`，一条命令启动；单测用内置 `node:test`。
需要 Node >= 20（开发机 Node 24）。不用 TypeScript 是为了免构建步骤，
类型靠契约注释与单测兜底。

### 启动

```bash
cd web
node server/index.mjs                     # 本机模式：http://127.0.0.1:8765/
TWINLINK_LAN=1 node server/index.mjs      # 局域网模式：打印带访问码的地址
```

环境变量：

| 变量 | 说明 |
| --- | --- |
| `TWINLINK_PORT` | 端口，默认 `8765` |
| `TWINLINK_LAN=1` | 绑 `0.0.0.0` 供局域网设备访问，且必须带访问码 |
| `TWINLINK_TOKEN` | 访问码；局域网模式未设则随机生成 6 位数字并打印（重启会变），本机模式设了也会校验 |
| `TWINLINK_ADB` / `TWINLINK_SCRCPY` | 指定工具路径，优先于 PATH（文件名必须是 adb/scrcpy） |
| `TWINLINK_SCRCPY_SERVER` | 指定随包 scrcpy-server jar 路径（自建一体投屏用；默认查 `web/tools/scrcpy-server` 与 scrcpy 旁的 share 目录） |
| `TWINLINK_DIST` | 前端构建产物目录，默认 `web/dist` |
| `TWINLINK_DESKTOP_DIR` / `TWINLINK_DOWNLOADS_DIR` / `TWINLINK_CACHE_DIR` | 覆盖桌面/下载/缓存目录（单测与特殊部署用） |

默认只绑 `127.0.0.1`。局域网模式下 API 要求 header `x-twinlink-token`
或查询参数 `?token=`；静态页面本身不设防（前端包里没有秘密），页面把
URL 里的 token 收进 sessionStorage 后带头请求。注意：局域网内知道访问码的
人都能操作手机文件与投屏，别把访问码发给不信任的人。另有两道防线挡
「本机浏览器被恶意网站当跳板」：本机模式校验 Host 必须是回环地址
（防 DNS rebinding），Origin 头存在时必须是回环或与 Host 一致；
JSON 接口要求 `Content-Type: application/json`。

静态文件托管 `web/dist/`（SPA 路由回退 `index.html`）；dist 不存在时
给友好提示页，API 仍可用。

### API 契约

错误统一返回 `{ "error": "中文说明" }` + 非 2xx（400 校验、401 访问码、
403 Host/Origin/越界文件、404、405、413 超限、415 非 JSON、500 启动失败、
504 命令超时）；`reveal` 与 `proxy/lan-bypass` 的失败按契约返回
200 + `{ ok: false, error }`，不假装成功。

| 接口 | 说明 |
| --- | --- |
| `GET /api/tool-status?adb=&scrcpy=` | `{ adb, scrcpy, adbSource, scrcpySource }`；配置路径（参数 > 环境变量）存在且文件名是工具名才用（`configured`），否则查 PATH（`path`），再没有为 `null`/`missing` |
| `POST /api/run` `{ program, args, timeoutMs }` | `{ code, stdout, stderr }`；见下方安全白名单；超时钳制 1 秒–10 分钟并 kill 子进程 |
| `POST /api/scrcpy/start` `{ program, args, adbPath }` | `{ ok: true }`；已有实例先停旧的；`adbPath` 注入 `ADB` 环境变量并把其目录并入 PATH |
| `GET /api/scrcpy/running` | `{ running }` |
| `POST /api/scrcpy/stop` | `{ ok: true }`；优雅停（SIGTERM / Windows `taskkill /T`），3 秒不退强杀，保录屏收尾；同台自建会话一并注销 |
| `POST /api/mirror/start` `{ serial, quality, adbPath, scrcpyPath, stayAwake, screenOff, clipboardSync }` | 登记自建一体投屏会话（校验 adb/随包 jar，缺了同步报错；同台原生窗先停）；真正推流在观看窗连 WS 后启动 |
| `POST /api/mirror/stop` `{ serial }` | 注销自建会话并停流（不带 serial 停全部） |
| `GET /api/mirror/running` | `{ running, serials }` 自建会话列表（`scrcpy/running` 已合并原生+自建） |
| `WS /api/mirror/stream?serial=&token=` | 自建推流：手写 WebSocket 推 H.264 帧（9 字节头+Annex-B），前端 WebCodecs 解码；控制 JSON（touch/scroll/key/text/clipboard）走 control socket 注入。须先 `mirror/start` 登记且带访问码，LAN 无码不推流 |
| `GET /api/dirs` | `{ desktop, downloads, cache }`；cache 为 `os.tmpdir()/twinlink-web` |
| `POST /api/prepare-dir` `{ path }` | `mkdir -p`，仅限三目录之下，返回 `{ ok: true, path }` |
| `POST /api/reveal` `{ path }` | 文件管理器打开（macOS `open -R` / Windows `explorer /select,` / Linux `xdg-open`），仅限三目录之下；失败 `{ ok: false, error }` |
| `POST /api/upload` | raw body + header `x-filename`（URL 编码）；存到 `cache/uploads/<随机子目录>/<消毒后文件名>`，流式写、上限 2GB，返回 `{ path, name, size }` |
| `GET /api/file?path=` | 文件内容，仅限缓存目录之下（缩略图用，含 realpath 复核防符号链接外指） |
| `GET /api/companion/apk-info` | `{ available, path, size, fileName }` 随包 APK（`web/companion/TwinLink-companion.apk`，env `TWINLINK_COMPANION_APK` 可覆盖）；缺失 `available:false` 如实报 |
| `POST /api/companion/install-apk` `{ serial, adbPath }` | 后端跑 `adb -s <serial> install -r <随包 APK>`（只装随包文件，不接受任意路径），返回 `{ code, stdout, stderr }` |
| `GET /api/companion/apk` | 下载随包 APK 到电脑（下载入口，只下发这一个文件） |
| `GET /api/proxy` | `{ enabled, server, override, platform, missing }`（后两项为附加字段，`missing` 是按本平台局域网段算的缺项）；Linux 返回 `enabled: false` 并带 `note` |
| `POST /api/proxy/lan-bypass` | 把局域网段合并进绕过列表（保留已有、去重），写后回读，返回 `{ ok, proxy, missing }`；失败带中文 `error` |

系统代理实现：macOS 用 `networksetup -getwebproxy/-getsocksfirewallproxy/
-getproxybypassdomains Wi-Fi` 读取、`-setproxybypassdomains` 写入
（局域网段 `192.168.0.0/16、10.0.0.0/8、172.16.0.0/12、*.local、<local>`，
与 macOS 版一致；网络服务名固定 `Wi-Fi`，改过名的机器会如实报错）。
Windows 用 `reg query/add` 读写 HKCU Internet Settings 的
`ProxyEnable/ProxyServer/ProxyOverride`（局域网段用通配写法
`localhost;127.*;192.168.*;10.*;172.16.*–172.31.*;<local>`，与 Windows 版一致；
写注册表后无法从 Node 广播 WinInet 刷新，新连接会读到新值，已打开的个别
应用可能需要重启）。Linux 暂不支持，返回说明。

### 安全白名单（/api/run 与 scrcpy/start）

- 程序 basename 必须是 `adb/adb.exe/scrcpy/scrcpy.exe`（或等于 tool-status
  已解析出的工具路径）；禁止 shell，参数数组直传。网页版前端不再跑
  `reg.exe`，代理走专用接口。
- 手机路径：参数中出现的 `/sdcard/...`（含引号包裹与 stat 脚本形态）必须在
  `/sdcard/Download、/sdcard/DCIM、/sdcard/Pictures、/sdcard/Movies`
  之下或等于其一，含 `..` 拒绝；裸 `/sdcard` 只允许 `df` 查容量；
  `adb shell` 里出现 `/data、/system` 等系统路径或相对穿越拒绝。
- 本地路径：`adb push/install` 的源文件须在上传临时目录或桌面/下载之下；
  `adb pull` 的目标须在桌面/下载/缓存之下（必须显式给目标）；
  `scrcpy --record` 须在三目录之下。都要求绝对路径。

### 模块划分（server/）

- `index.mjs` 入口：读环境变量、打印地址与访问码、优雅退出；
- `api.mjs` 路由层：`createApp()` 可注入 dirs/platform/auth/proxy/scrcpy/opener 供单测；
- `auth.mjs` 访问码、Host/Origin 检查；
- `tools.mjs` adb/scrcpy 路径解析；
- `runner.mjs` 命令执行与全部白名单校验；
- `scrcpy.mjs` scrcpy 长驻进程管理（原生窗口/录屏）；
- `mirror-stream.mjs` 自建一体投屏：自己拉 scrcpy-server jar、adb forward、
  video/control socket、手写 WebSocket 推 H.264、控制注入（零依赖）；
- `proxy.mjs` 系统代理解析（纯函数）与读写服务；
- `dirs.mjs` 已知目录、路径包含判断、上传文件名消毒；
- `static.mjs` dist 静态托管与提示页。
- `companion-apk.mjs` 手机 App 随包 APK 解析与一键推送安装（只装随包文件）。

### 后端单测

```bash
cd web
node --test tests/server.test.mjs
```

假 adb/scrcpy 脚本 + 注入的目录/代理 exec，不碰真手机、不改真系统设置；
覆盖工具解析、路径白名单与穿越拒绝、token/Host/Origin 鉴权、mac/win
代理解析与合并写入、上传消毒与超限、静态托管与穿越拒绝、scrcpy 启停。
真机相关（真 adb 连手机、真 scrcpy 窗口、macOS/Windows 真代理写入）
需在对应平台实测。

## 体验对齐（与 Mac/Windows 同步）

- **自动发现连接**：后端自实现 mDNS 组播浏览 `_twinlink._tcp`（`server/mdns.mjs`，
  零依赖，三平台一致），发现列表点「连接」经后端发
  `POST 手机:49322/v1/connect-request` 等手机确认（200 存 token / 403 / 408）；
  发现不到（防火墙/AP 隔离）手动输入手机 IP 走同一协议。扫码/配对码/USB 保留。
- **同步设置**：剪贴板双向、通知同步与模式（全部/仅验证码/仅重要应用）四端统一
  `GET/POST /v1/settings`（需 token），改动推送对方并持久化。桌面伴侣监听默认
  49321（`TWINLINK_COMPANION_PORT` 可改、设 0 关闭），手机回连推设置/剪贴板/通知；
  前端经 `/api/companion/*` 读写。关掉的方向不发送/不应用，通知关或被过滤不弹。
  注意：伴侣监听绑局域网且靠配对 token 把关，未配对一律 401。
- **多设备**：上限 4 台，列表切换，每台独立投屏（后端 scrcpy 按 serial 分进程）；
  状态常驻条显示电量/延迟，断线退避自动重连，已配对开机自动连。
- **投屏一体窗口（真嵌入）**：自建模式下手机画面与控件同一窗口——后端自己拉
  随包 scrcpy-server、WS 推 H.264 与 Opus 音频包、前端 WebCodecs 硬解到
  canvas 并播放手机声音（舞台右上角可静音，安卓 11 以上；音频失败不影响画面），顶栏 +
  右侧 36px 无边框图标栏（音量+/音量−/电源/截图/录屏/全屏/粘贴）+ 底部三键，
  鼠标点按拖动/滚轮/键盘（含中文输入、Ctrl+V 粘贴）走 control socket 注入；
  优先独立弹窗，弹窗被拦截或被关时画面嵌回主页面一体窗继续看。原生模式仍是
  纯 scrcpy 窗口不加控件；录屏走原生 scrcpy 保 MP4+声音，此时一体窗只做控制窗。
  画质默认流畅档低延迟（1024·2M·30fps），均衡/清晰可选。WebCodecs 需安全
  上下文：本机 localhost 可用，局域网 http 打开时浏览器不开放解码，界面会明说
  并引导切原生窗口。
- **设备去重（第五批）**：已有同名设备连上时，隐藏同名未连接旧广播/离线行，
  扫描与设备列表只显示一台（配对记录不删，断开后回来）。
- **传图完整性（第五批）**：空文件（0 字节）发送前拦截不落盘；push 后查手机端
  字节数与源大小对账，对不上删残文件自动重试（最多 3 次），最终失败也清理，
  相册不留 0 字节坏图。
- **Toast**：截图/传文件/装 APK/发剪贴板/连接等成功失败小提示，验证码可一键复制。
- **粘贴二维码**：按钮/Ctrl/Cmd+V/拖图片：浏览器 clipboard API 读图，本地
  BarcodeDetector 能解码就直接手机打开，解不出传手机相册长按识别；链接文本直接
  手机打开。限制：读剪贴板需安全上下文（localhost 或 HTTPS）与浏览器权限，
  被拒时用 Ctrl/Cmd+V 粘贴事件或拖拽兜底。
- **首次三步引导**：首次打开展示，可跳过，同步设置卡里可重看。

真机未测：伴侣协议以假手机/单测/本地冒烟验证，真实手机确认、mDNS 局域网可见性、
通知/剪贴板推送需真机联调后确认。
- **手机扫码连电脑**：连接区展示配对二维码，JSON 为
  `{"app":"twinlink","v":1,"role":"desktop","name","host","port":49321,"code":"6位"}`；
  手机扫后 `POST 电脑:49321/v1/pair {code,phoneName,phoneHost,phonePort}`，
  成功 200 `{token,desktopName}`，失败 401（码不对/过期/已用/失败 5 次作废）/
  403（非局域网/配对满 4 台）。码 5 分钟一次性，过期自动刷新，也可手动刷新；
  伴侣监听端口改 `TWINLINK_COMPANION_PORT` 时二维码 port 跟着变。
- 同步设置含 `verificationCodeAlways`（默认开）：白名单模式下验证码通知始终放行，
  同步设置卡可关。
