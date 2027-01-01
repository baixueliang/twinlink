# TwinLink（双生）局域网协议 v1

手机伴侣 App 与电脑端之间的通信协议。设计原则：简单、可审计、仅局域网。
电脑端（Mac/Windows）与安卓端都照此实现；参考实现见 `macos/companion-receiver/`。

## 传输与端口

- 传输：局域网 HTTP/1.1，JSON 请求/响应（文件传输为原始字节流）。无 TLS：
  威胁模型是家庭/办公室局域网，靠配对 token 鉴权；**不要**把端口映射到公网。
- 手机端服务端口：`49322`（电脑 → 手机：配对、剪贴板、文件、ping、断开）
- 电脑端服务端口：`49321`（手机 → 电脑：通知、剪贴板、文件、ping、断开）
- 双方都必须拒绝非私网来源地址（`10/8`、`172.16/12`、`192.168/16`、
  `169.254/16`、`100.64/10`、回环），返回 `403 forbidden_non_lan`。
- 请求体上限：JSON 256KB、剪贴板文本 100,000 字、单文件 200MB。

## 配对

主路径是**手机扫电脑的二维码**（第二批定死，电脑端照此实现）；备选是电脑手动
输入手机配对码；自动发现点连接见下文。三条路得到的 token 等价。

### 主路径：手机扫码连电脑

1. 电脑显示配对二维码，内容是 JSON：
   `{"app":"twinlink","v":1,"role":"desktop","name":"<电脑名>","host":"<电脑局域网IP>","port":49321,"code":"123456"}`
   （`role` 必须显式为 `desktop`，手机据此区分扫错了端；`code` 6 位数字、
   5 分钟过期、**一次性**，连续失败 5 次作废，电脑可随时刷新。）
2. 手机扫码（相机或从相册选图识别）并校验 `app`/`v`/`role`/`host`（须局域网
   地址）/`port`/`code` 后，向电脑发起：
   `POST http://<host>:<port>/v1/pair`
   ```json
   {"code":"123456","phoneName":"<手机名>","phoneHost":"<手机IP>","phonePort":49322,"deviceId":"<手机稳定UUID>"}
   ```
3. 电脑校验配对码后生成 token（32 字节随机数，64 位小写 hex），响应：
   ```json
   {"token":"<64位hex>","desktopName":"<电脑名>"}
   ```
   失败返回 `401`/`403` 带统一错误体 `{"error":{"code":"...","message":"..."}}`
   （如 `pairing_invalid` 配对码不正确或已用过、`pairing_expired` 已过期、
   `too_many_attempts` 尝试过多、`pairing_full` 已达上限），手机按 `error.code`
   给用户提示。手机保存配对记录（上限 4 台桌面，见「多设备」）并把这台设为
   界面上的「当前电脑」。
- `deviceId` 是手机首次启动生成并持久化的 UUID（不含硬件标识）：电脑靠它认
  同一台手机，满 4 台时同机重配不占名额、替换旧 token（旧 token 立即失效）；
  旧版 App 不带 `deviceId` 时退回按 `phoneHost` 认同机。两台不同 `deviceId`
  即使同 IP（IP 复用）也不误并。电脑端（网页版/Windows）已配对记录落盘
  `~/.twinlink/companion-pairings.json`，服务重启自动恢复；解除配对时前端
  权威同步撤销，启动合并登记不会清掉恢复的记录。
- 配对码过期/已用后电脑端服务端自动换新码，前端轮询状态回读
  （网页版 `GET /api/companion/pairing-code`、Windows `companion_pairing_status`）
  以服务端码为准展示；连续失败 5 次作废**不**自动换码（防绕限爆破），
  回读 `reason=voided`，须用户手动刷新。
- 手机端**不再展示自己的二维码**；只保留 6 位配对码作手动备选（见下）。

### 备选：电脑手动输入手机配对码

1. 手机打开 TwinLink，显示 6 位配对码与手机局域网地址（不显示二维码）。
2. 电脑端手动输入手机 IP + 配对码，向手机发起：
   `POST http://<手机IP>:49322/v1/pair`
   ```json
   {"code":"123456","desktopName":"MacBook","desktopHost":"192.168.1.2","desktopPort":49321}
   ```
3. 手机校验配对码后生成 token（32 字节随机数，64 位小写 hex），双方保存：
   ```json
   {"token":"<64位hex>","phoneName":"<手机名>","phonePort":49322}
   ```
- 配对码规则：6 位数字、5 分钟过期、**一次性**（成功即作废）、连续失败 5 次作废、
  手机上可随时刷新。电脑地址必须是局域网地址。
- 之后所有请求带头：`Authorization: Bearer <token>`。token 只存本机，不上云。
- 断开配对：任一端 `POST /v1/unpair`（需 token），双方只清除该条配对记录。
- 多设备：手机端配对记录为列表（上限 4 台桌面），每条
  `{token, desktopName, desktopHost, desktopPort}`；同一桌面（host+port 相同）
  重新配对替换旧记录并换新 token；已满 4 台再配新桌面返回
  `409 pairing_full`，须先在手机上删除一台。鉴权时 token 匹配任一记录即可。
  通知/剪贴板/文件/设置变更**只发给「当前电脑」**（2026-12-31 老板定：
  多设备时发送/同步只作用于当前电脑并显示电脑名防误操作，断开单台不影响
  其他台；上限仍 4 台）。「当前电脑」存手机本地、不上协议，点选配对记录
  即切换。打开 App 自动扫描已配对电脑（ping 探活 + 带 token 校验同步
  通道，前台周期复查），mDNS 发现已配对电脑换 IP 时靠名字认回、token
  校验通过才更新地址。
  电脑端同理可记多台手机（见下「自动发现」）。

## 接口

### `GET /v1/ping`（双向，仅局域网校验、不需 token，用于探活与识别设备）
响应：`{"app":"twinlink","v":1,"name":"<设备名>","role":"phone|desktop","time":<epoch毫秒>}`

### `POST /v1/notifications`（手机 → 电脑）
```json
{"id":"<通知key>","appName":"微信","packageName":"com.tencent.mm",
 "title":"标题","text":"正文","postedAt":1735689600000,
 "isVerificationCode":true,"verificationCode":"884821"}
```
`verificationCode` 仅在识别到验证码时出现。电脑端应弹系统通知；
验证码类建议在通知里突出显示并提供一键复制。

### `POST /v1/clipboard`（双向）
```json
{"text":"要同步的文字","sentAt":1735689600000}
```
注意 Android 10+ 后台应用不能读写剪贴板：手机端收到后先暂存并提醒，
用户打开 TwinLink 时才真正写入系统剪贴板；手机 → 电脑需用户在 App 内点按发送。
对应方向开关关闭时发送方不发送；接收方若仍收到，忽略并回
`200 {"stored":false,"ignored":true}`（电脑端同理 `{"ok":true,"ignored":true}`）。

### `POST /v1/files`（双向，原始字节流）
- 头 `X-TwinLink-Filename: <URL编码的UTF-8文件名>`，`Content-Type` 为文件 MIME；
  完整性头 `X-TwinLink-Size: <字节数>` 与 `X-TwinLink-Sha256: <内容 SHA-256 小写十六进制>`
  （发送方应带，接收方据此校验；手机端发送必带）。
- 请求体即文件内容（Content-Length 或 chunked 均可）。接收方清洗文件名
  （防路径穿越）后保存：手机存公共 `Download` 文件夹，电脑存 `~/Downloads/TwinLink/`。
- **完整性口径（双向）**：0 字节、传输截断、实际字节数与声明/Content-Length
  对不上、校验和对不上、图片解不开，一律**不落盘**并回 `400`
  （`empty_file` / `incomplete_file`，message 为人话原因+重试下一步），
  绝不存 0 字节空文件还报成功；保存中途失败须清理占位残件。
  发送方须核对响应 `size` 与发出字节数一致，对不上算没送达、提示重试。
- 响应：`{"savedAs":"<实际保存文件名>","size":<字节数>,"sha256":"<内容校验和>"}`。
- 手机端收到**图片**（MIME 为 image/* 或常见图片扩展名）时改存相册
  `Pictures/TwinLink/`，响应多带 `"savedTo":"gallery"`（其余文件为
  `"downloads"`）；并本地尝试识别图中二维码，识别到时响应多带
  `"qrContent":"<内容>"`，手机弹通知并在 App 内展示、可一键复制。
  识别纯本地（ZXing），不联网；解不出不报错。

### `POST /v1/unpair`（双向，需 token）
请求体 `{}`，响应 `{}`。接收方只清除该 token 对应的配对记录。

### `GET|POST /v1/settings`（双向，需 token）
见下「同步设置」。

### `POST /v1/connect-request`（电脑 → 手机，免 token、仅局域网）
见下「自动发现与点连接确认」。

### `POST /v1/ring`（电脑 → 手机，需 token，找手机响铃）
```json
{"action":"start","seconds":30}
```
`action` 为 `start`/`stop`（空体按 start）；`seconds` 钳制 5–60、默认 30，
超时自动停。响应 `{"ok":true,"ringing":true,"seconds":30}`。
手机端用**闹钟通道**（STREAM_ALARM）循环播放系统闹钟铃声并震动：
静音/震动模式下仍出声（勿扰是否放行由系统勿扰设置决定）；响铃期间临时
把闹钟音量拉满、停后恢复原音量，不改铃声模式；同时发高优先级通知带
「停止响铃」按钮。未配对同步的电脑没有 token，只能退回 adb 震动兜底
（无铃声，界面须如实说明）。

## 错误格式与错误码

统一：`{"error":{"code":"<错误码>","message":"<人类可读说明>"}}`

| HTTP | code | 含义 |
|---|---|---|
| 400 | `bad_request` | 请求格式错误 |
| 400 | `empty_file` | 文件 0 字节，拒绝保存，请重新发送 |
| 400 | `incomplete_file` | 文件没传完整/校验对不上，拒绝保存，请重新发送 |
| 401 | `unauthorized` | 未配对或 token 无效 |
| 403 | `pairing_invalid` | 配对码不正确 |
| 403 | `forbidden_non_lan` | 来源不是局域网地址 |
| 403 | `rejected` | connect-request 被手机用户拒绝 |
| 404 | `not_found` | 未知接口 |
| 408 | `connect_timeout` | connect-request 60 秒无人确认 |
| 409 | `connect_pending` | 已有待确认的 connect-request（防刷） |
| 409 | `pairing_full` | 已配对设备达上限 4 台 |
| 410 | `pairing_expired` | 配对码已过期，请在手机刷新 |
| 413 | `too_large` | 超过大小上限 |
| 429 | `too_many_attempts` | 配对尝试过多，请在手机刷新配对码 |
| 500 | `internal` | 接收方内部错误 |

## 安全说明

- 无任何硬编码个人信息/IP/序列号；设备名来自系统型号或用户设置。
- token 比较用定长比较；配对码一次性 + 过期 + 限次，防局域网内爆破。
- 明文 HTTP 仅适用于可信局域网；公共 Wi-Fi 下请勿配对/同步敏感内容。
  后续版本计划：配对后协商密钥做消息加密（协议 v2）。

## 自动发现与点连接确认（connect-request）

- 手机端用 mDNS 广播 `_twinlink._tcp`（安卓 NsdManager），TXT 记录带
  `name=<手机名>`、`port=49322`（另带 `app=twinlink`、`v=1`），
  服务端口 `49322`。电脑端（Mac 用 NWBrowser）浏览该服务，
  在「附近的手机」列表里展示，点「连接」发起：

  `POST http://<手机IP>:49322/v1/connect-request`（免 token、仅局域网）
  ```json
  {"desktopName":"MacBook","desktopHost":"192.168.1.2","desktopPort":49321}
  ```
- 手机弹确认框（前台界面弹窗 + 高优先级通知带允许/拒绝按钮）：用户允许
  返回 `200 {"token":"<64位hex>","phoneName":"<手机名>","phonePort":49322,"deviceId":"<手机稳定UUID>"}`；
  拒绝返回 `403 {"error":{"code":"rejected","message":"..."}}`；
  60 秒无人操作返回 `408 connect_timeout`。电脑端等待期间显示
  「等手机确认…」，其 HTTP 读超时须 >60 秒。
- 防刷：同一时刻只允许一个待确认请求；已有待确认时新请求（含同一桌面
  重复发起）直接返回 `409 connect_pending`，不弹窗。允许但手机已配满
  4 台桌面时返回 `409 pairing_full`。`desktopHost` 必须是局域网地址，
  否则 `403 forbidden_non_lan`。
- 配对成功后双方保存 token，后续请求带 `Authorization: Bearer <token>`。
  电脑端配对记录存列表（上限 4 台），每台 `{token, deviceId, phoneHost, phonePort, phoneName}`，
  可切换当前设备；伴侣配对管通知/剪贴板/设置，投屏仍走无线调试/USB（adb）。
- 扫码配对（手机扫电脑二维码）与备选配对码（`POST /v1/pair` 双向）保留，
  三条路得到的 token 等价。

## 同步设置（settings）

`GET /v1/settings`（需 token）返回完整设置；
`POST /v1/settings`（需 token，可只传改动的部分字段）合并后返回完整设置：

```json
{"clipboardDesktopToPhone":true,"clipboardPhoneToDesktop":true,
 "notificationSync":true,"notificationMode":"all","importantApps":["com.tencent.mm"],
 "verificationCodeAlways":true}
```

- `notificationMode`：`all` 全部同步；`code` 只同步含验证码的通知；
  `important`（白名单模式）同步 `importantApps`（包名列表）里的应用，
  外加 `verificationCodeAlways` 的放行（见下）。
  过滤以手机发送端为准（不合模式的不发出）；电脑接收端可再按同一
  settings 过滤展示（`{"ok":true,"shown":false}`），双保险。
- `verificationCodeAlways`（bool，默认 `true`，第二批新增）：只在
  `important` 白名单模式下生效——为 `true` 时，白名单**外**应用的验证码
  通知也放行（普通通知仍拦）；为 `false` 时恢复第一批严格白名单语义
  （只发白名单内应用，验证码也不例外）。`all`/`code` 模式不受此开关影响，
  `notificationSync=false` 时验证码也不发。旧端不传此字段按 `true` 处理，
  类型错误返回 `400 bad_request`。
- 默认全开、`notificationMode=all`；`importantApps` 默认预置常用应用
  （微信 `com.tencent.mm`、支付宝、短信、QQ、企业微信、钉钉、飞书等），
  用户在任一端勾选增删（手机端从已装应用列表勾选、带搜索，不只预置清单），
  清单清洗规则：只留合法包名、去重、上限 50。
- 部分更新：POST 只传改动字段即可，未传字段保持不变；类型错误或非法
  `notificationMode` 返回 `400 bad_request`，不落盘。
- 任一端修改后 `POST` 推送给对方，对方持久化并立即应用、更新界面；
  收到推送的一方不回推给来源，避免环路（手机可转发给其他已配对桌面，
  使多台桌面设置一致）。配对成功后电脑端先 `GET` 采用手机端
  现有设置，拉不到再把本机设置 `POST` 过去。
- 开关语义：`clipboardDesktopToPhone=false` 时电脑不发送剪贴板；
  `clipboardPhoneToDesktop=false` 时电脑收到手机剪贴板不应用
  （响应 `{"ok":true,"ignored":true}`）；`notificationSync=false`
  或模式过滤掉的通知不弹系统通知（响应 `{"ok":true,"shown":false}`）。

## 热点直连（无路由器时）

热点直连不新增协议接口，只是换一条网络路径：手机开热点、电脑加入该热点，
两端进入同一局域网后，复用既有的扫描发现（mDNS + `connect-request`）、
App 扫码配对与全部接口，端口与鉴权不变。

- 安卓端用 `WifiManager.startLocalOnlyHotspot` 开本地热点（系统生成热点名/密码，
  App 不能指定；该热点不共享手机流量、无互联网）。界面展示热点名、密码与
  标准 Wi-Fi 二维码 `WIFI:T:WPA;S:<名>;P:<密码>;;`（名/密码中的
  `\ ; , : "` 须反斜杠转义；开放网络用 `WIFI:T:nopass;S:<名>;;`），
  电脑系统相机/设置扫码或在 Wi-Fi 列表手动选该热点加入（系统会弹加入确认，
  App 不能静默切换电脑 Wi-Fi）。
- 开不了（厂商限制、权限被拒、信道占用等）时降级：引导用户到系统设置手动开
  个人热点，再把热点名/密码填回 App 展示同样的二维码与明文。
- 电脑连手机热点期间没有原来的 Wi-Fi 网络（上不了外网，除非另有网线）；
  两端界面须明说，断开时引导电脑切回原 Wi-Fi（系统可能自动切回，不保证）。
- 热点网段通常为 `192.168.43.x` 等私网段，仍在本文「仅私网」校验范围内；
  电脑端代理的局域网直连规则须覆盖该网段（`192.168.0.0/16` 已覆盖）。
- 手机端权限：`CHANGE_WIFI_STATE` + Android 13+ `NEARBY_WIFI_DEVICES`
  （`neverForLocation`），Android 12 及以下 `ACCESS_FINE_LOCATION`。
  部分厂商对 LocalOnlyHotspot 有并发/时长限制，须真机验证。

## 电脑端实现说明（Mac）

- Mac App 内嵌 receiver 服务监听 `49321`（NWListener + HTTP/1.1）：
  `GET /v1/ping`、`GET|POST /v1/settings`、`POST /v1/notifications`
  （弹系统通知，验证码自动复制到剪贴板）、`POST /v1/clipboard`
  （写入 Mac 剪贴板）、`POST /v1/files`（存 `~/Downloads/TwinLink/`）、
  `POST /v1/unpair`。除 ping 外都要 token，且 token 须属于已配对列表；
  非私网来源一律 `403 forbidden_non_lan`。
  `macos/companion-receiver/` 的 Python 实现仍可作无 GUI 时的参考/替补，
  但与 App 同时跑会抢 49321 端口，二选一。
- Mac 剪贴板变化时（开关开着且已配对）自动 `POST /v1/clipboard` 到当前手机；
  投屏的 scrcpy 剪贴板自动同步是双向的，任一方向开关关时 Mac 端会关掉它，
  允许的方向只走伴侣通道，避免绕过开关。
- 局域网 HTTP 需在 App 的 Info.plist 带 `NSAllowsLocalNetworking`、
  `NSLocalNetworkUsageDescription` 与 `NSBonjourServices`
  （`_twinlink._tcp` 等），见 `macos/build.sh`。
