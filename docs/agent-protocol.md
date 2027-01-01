# TwinLink Agent 协议

给 Agent 一套可直接调用的本地协议操作手机——不是复制一段指令让 AI 提问，
而是 Agent 通过 HTTP API / CLI / MCP 三层直接执行（底层 adb，拟人化与
危险确认由协议层保证）。四端共用同一份零依赖 Node 实现（仓库 `agent/`）。

## 接入方式（任选）

### 1. 一句标准话装 skill（最省事）

在 TwinLink 的「Agent 接入」卡片点「复制 skill 标准句」，发给你的 Agent：

> 请用 TwinLink 操作我的手机，先按这个链接装 skill 并确认手机在线，
> 然后告诉我你能做什么：https://github.com/baixueliang/twinlink-skill/blob/main/skills/twinlink/SKILL.md

**占位说明（重要）**：`baixueliang/twinlink-skill` GitHub 仓库尚未创建/
公开、也未上传 Git，此链接目前打不开，是为开源预留的正式地址。Agent
打不开链接时**不得声称已按链接安装**，须改走本地随包文件（内容一致），
标准句不变、仓库公开后自动生效：

- macOS 已装 App：`/Applications/手机助手.app/Contents/Resources/skills/twinlink/SKILL.md`
  与同包 `Contents/Resources/agent/`（App 改名 TwinLink 后换名即可；
  包内 `Contents/Resources/tools/` 自带 node/adb，adb 会被自动发现）；
- 源码仓库：`skills/twinlink/SKILL.md` + `agent/`；
- Windows 已装 App：安装目录 `resources/skills/` + `resources/agent/`，
  没随包时回退 `%USERPROFILE%\phone-link-agent`。

skill 文件为标准 skill 格式，教 Agent 定位工具、连接检查、每步截图
确认、拟人化不要关、危险操作先确认、失败处理。仓库
`skills/twinlink/SKILL.md`、skill 仓 `twinlink-skill/skills/twinlink/SKILL.md`
与 Windows 随包副本三处必须同版（改一处同步三处）。

### 2. MCP（Claude Code / Cursor 等）

卡片「复制 MCP 配置」，或手动加进 MCP 配置：

```json
{
  "mcpServers": {
    "twinlink": {
      "command": "node",
      "args": ["<TwinLink目录>/agent/mcp.mjs"]
    }
  }
}
```

工具：`twinlink_device_info`、`twinlink_notifications`、`twinlink_screenshot`
（返回 PNG 图片）、`twinlink_tap`、`twinlink_swipe`、`twinlink_input`、
`twinlink_key`、`twinlink_open_app`、`twinlink_file_push`、`twinlink_file_pull`。
stdio 本地进程即信任边界，进程内直连 adb，不走 HTTP/token。

### 3. CLI

```bash
node agent/twinlink.mjs devices --json       # 先查连接（= device-info）
node agent/twinlink.mjs device-info --json   # 同上，正式名
node agent/twinlink.mjs screenshot --out /tmp/twinlink.png  # 存 PNG 文件
node agent/twinlink.mjs screenshot --json    # 图片 base64 在 data 字段，不是路径
node agent/twinlink.mjs open 微信
node agent/twinlink.mjs tap 500 800
node agent/twinlink.mjs swipe 500 1600 500 600
node agent/twinlink.mjs input 你好
node agent/twinlink.mjs key back
node agent/twinlink.mjs --help               # 全部子命令
```

无服务时自动拉起 `agent/server.mjs`（分离进程常驻 49323）再走 HTTP；
`--direct` 跳过 HTTP、进程内直连 adb。退出码：0 成功，2 需确认
（加 `--confirm` 重跑），1 失败，64 用法错误。

别名（兼容 skill 旧写法，效果等价）：`devices`=`device-info`、
`open-app`=`open`、`push`=`file-push`（只给本地文件时默认传到手机
`/sdcard/Download/<文件名>`）、`pull`=`file-pull`（本地路径是目录时
自动补手机文件名）。同一台手机可能同时出现 IP 与 mDNS 两条设备记录
（同一设备两个通道），以 device-info 的 `serial` 选中项为准。

### 4. HTTP API

- 地址：`http://127.0.0.1:49323/agent/v1`（只绑回环，局域网访问不到；
  49323 避开伴侣通道 49321/49322）
- 鉴权：`Authorization: Bearer <token>`。token 本地生成持久化在
  `~/.twinlink/agent-token`（文件权限 600），卡片可复制/重置，
  或 `node agent/twinlink.mjs token [--reset]` 查看/重置。无 token /
  错 token 返回 401 `unauthorized`；token 不要贴进聊天/日志/对外消息。
  纯 HTTP 接入且服务没起时，先跑一次 CLI 任意命令（自动拉起）或
  `node agent/server.mjs`。
- 网页版后端也在自己的端口上挂同等 `/agent/v1/*` 路由（复用同一逻辑），
  独立服务 49323 可在卡片里启停。Windows/Mac 卡片启停的是随包
  `agent/server.mjs`（需本机有 Node >= 18）。

| 端点 | 说明 |
|---|---|
| `GET /agent/v1/health` | 服务探活 |
| `GET /agent/v1/device-info` | 连接状态/型号/屏幕/电量（先调这个） |
| `GET /agent/v1/notifications` | 最近通知（伴侣配对同步缓存，无则空+说明） |
| `POST /agent/v1/screenshot` | `{}` -> PNG base64；`{"format":"png"}` 或 `Accept: image/png` -> PNG 二进制 |
| `POST /agent/v1/tap` | `{"x":500,"y":800}` |
| `POST /agent/v1/swipe` | `{"x1":500,"y1":1600,"x2":500,"y2":600,"durationMs":350}` |
| `POST /agent/v1/input` | `{"text":"你好"}` |
| `POST /agent/v1/key` | `{"key":"back\|home\|recents\|power\|volume-up\|volume-down","longPress":false}` |
| `POST /agent/v1/open-app` | `{"name":"微信"}` 或 `{"package":"com.tencent.mm"}` |
| `POST /agent/v1/file-push` | `{"localPath":"/path/a.txt","phonePath":"/sdcard/Download/a.txt"}` |
| `POST /agent/v1/file-pull` | `{"phonePath":"/sdcard/Download/a.txt","localPath":"/path/a.txt"}` |

通用可选字段：`serial`（多台设备指定）、`humanize`（默认 true）、
`confirm`（危险操作确认后 true）。错误统一
`{"error":{"code":"...","message":"中文说明"}}` + 非 2xx 状态码。

## 拟人化（协议层默认，Agent 不用自己记得）

- tap 实际落点在请求坐标 ±8px 内随机偏移（响应里 `actual` 是真实落点）；
- swipe 走二次贝塞尔曲线多段变速（`input motionevent`，老机型自动回退单段）；
- 每个动作前随机停顿 300–1200ms（响应里 `pausedMs`）。
- 传 `humanize:false` 关闭（仅精确调试用，正常操作不要关）。

## 危险操作确认

以下操作返回 **409** `{"error":{"code":"confirmation_required","reasons":[...]}}`，
Agent 必须先向用户确认、点头后带 `confirm:true`（CLI `--confirm`）重发：

- `input` 文本命中支付/删除/发布类关键词
  （支付、付款、转账、红包、提现、删除、清空、卸载、发布、发送、pay、delete 等）；
- `open-app` 目标命中同类关键词（如支付宝/alipay）；
- `file-push` 覆盖手机已有文件、`file-pull` 覆盖电脑已有文件；
- `key power` 长按（`longPress:true` 或 `durationMs>=800`）。

tap/swipe 是裸坐标，协议层无法判断点了什么——Agent 必须先截图看清画面，
点到「删除/支付/发布」类按钮前同样先向用户确认（skill 里写死了这条）。

## 通知来源

手机与 TwinLink 伴侣配对并开启通知同步后，通知缓存在电脑端：
Mac App 写 `~/.twinlink/notifications.json`（最近 50 条），网页后端用内存
历史，独立服务/CLI/MCP 读缓存文件。没配对时返回空列表 + 说明，不编造。

## 环境变量

| 变量 | 说明 |
|---|---|
| `TWINLINK_AGENT_PORT` | 服务端口（默认 49323） |
| `TWINLINK_AGENT_TOKEN` | 直接指定 token（优先于 token 文件） |
| `TWINLINK_AGENT_TOKEN_FILE` | token 文件路径（默认 `~/.twinlink/agent-token`） |
| `TWINLINK_ADB` / `TWINLINK_AGENT_ADB` | adb 路径（默认 macOS `/opt/homebrew/bin/adb`，否则 PATH 查找） |
| `TWINLINK_SERIAL` | 默认设备序列号 |

## 已知限制

- `input` 非 ASCII（中文等）部分机型 `adb input text` 会丢弃：响应带
  `warning`，Agent 必须截图确认；失败可改走伴侣剪贴板同步后长按粘贴。
- Windows 打包需把仓库 `agent/` 与 `skills/` 放进 Tauri resources
  （`tauri.conf.json` 的 `resources` 增加 `"agent/"`、`"skills/"`），
  Mac 打包同理放进 App Resources；未随包时卡片回退找
  `~/phone-link-agent` 等位置，找不到如实报错。
- 协议服务需要 Node >= 18（CLI/MCP 同样）；没有 Node 时卡片会明说。
