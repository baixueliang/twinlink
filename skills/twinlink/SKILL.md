---
name: twinlink
description: 用 TwinLink 本地协议操作用户的安卓手机（截图、点击、滑动、输入、打开应用、传文件、读通知）。当用户让你操作手机、看手机上的数据/消息、打开手机应用、传手机文件时使用。经本地 HTTP API（127.0.0.1:49323）/ CLI / MCP 三种方式接入，底层 adb，拟人化与危险确认由协议层保证。
---

# TwinLink：操作用户的手机

TwinLink 在用户电脑上提供本地协议服务，Agent 直接调用即可操作手机，
不用复制指令、不用自己拼 adb。

## 第 0 步：装 skill / 定位工具（链接打不开时走本地，别假装装好）

标准句里的链接是
`https://github.com/baixueliang/twinlink-skill/blob/main/skills/twinlink/SKILL.md`。
**该 GitHub 仓库尚未创建/公开前，此链接是占位、会打不开**——打不开不等于
装好了，不要向用户声称已按链接安装；改用电脑上随 TwinLink 打包的本地文件，
内容与本文件一致：

| 场景 | skill 文件 | CLI / MCP 文件 |
|---|---|---|
| macOS 已装 App（当前名「手机助手」，后改名 TwinLink） | `/Applications/手机助手.app/Contents/Resources/skills/twinlink/SKILL.md`（改名后把 `手机助手` 换 `TwinLink`） | 同目录 `../../agent/twinlink.mjs`、`../../agent/mcp.mjs`，即 `/Applications/手机助手.app/Contents/Resources/agent/` 下 |
| 源码仓库 | `<仓库>/skills/twinlink/SKILL.md` | `<仓库>/agent/twinlink.mjs`、`<仓库>/agent/mcp.mjs` |
| Windows 已装 App | 安装目录 `resources/skills/twinlink/SKILL.md` | 安装目录 `resources/agent/` 下；没随包时回退 `%USERPROFILE%\phone-link-agent` |

「安装」= 把本文件读完并按下面接入；支持 skill 目录的 Agent 可把整个
`skills/twinlink/` 拷进自己的 skills 目录。不需要 pip/npm 安装任何依赖
（零依赖），只需要 Node >= 18（macOS 包内自带
`/Applications/手机助手.app/Contents/Resources/tools/node`，系统没装 node
就用它；adb 同理包内 `tools/adb` 会被自动发现，不用另装）。

下文 `<agent目录>` 指上表定位到的 `agent/` 绝对路径。先验证工具在：

```bash
node <agent目录>/twinlink.mjs --help
```

## 接入方式（三选一，效果等价）

1. **MCP**（首选，若你的客户端支持 MCP）：把下面配置加进 MCP 配置
   （`<agent目录>` 换成上一步定位到的绝对路径），重启/重连后工具名为
   `twinlink_device_info`、`twinlink_screenshot`、`twinlink_tap`、
   `twinlink_swipe`、`twinlink_input`、`twinlink_key`、
   `twinlink_open_app`、`twinlink_file_push`、`twinlink_file_pull`、
   `twinlink_notifications`。

   ```json
   {
     "mcpServers": {
       "twinlink": {
         "command": "node",
         "args": ["<agent目录>/mcp.mjs"]
       }
     }
   }
   ```

2. **CLI**：`node <agent目录>/twinlink.mjs <子命令> --json`
   （无服务时自动拉起；子命令见 `--help`）。
3. **HTTP API**：`http://127.0.0.1:49323/agent/v1/*`（只绑回环），
   头 `Authorization: Bearer <token>`，token 在 `~/.twinlink/agent-token`
   （或 `node <agent目录>/twinlink.mjs token` 查看；token 不要贴进聊天/
   日志/对外消息）。端点：`GET health`、`GET device-info`、
   `GET notifications`、
   `POST tap|swipe|input|key|screenshot|open-app|file-push|file-pull`。
   无 token / 错 token 返回 401，先查 token 文件，别反复猜。

完整协议见仓库 `docs/agent-protocol.md`（随包时在 TwinLink 仓库里）。

## 开工前检查（确认手机在线）

```bash
node <agent目录>/twinlink.mjs devices --json     # = device-info，确认在线
node <agent目录>/twinlink.mjs screenshot --out /tmp/twinlink.png
# 或 screenshot --json：图片以 base64 放在返回的 data 字段（不是文件路径）
```

`connected:true` 且有型号/屏幕/电量才算在线；同一台手机可能同时出现
IP 与 mDNS 两条记录（同一设备两个通道），以 `serial` 字段选中的为准，
不要误报「两台手机」。`connected:false` 就停下来告诉用户怎么连
（开无线调试同 Wi-Fi 或插 USB；unauthorized 要在手机上点允许），
不要盲试点击。

## 常用命令（CLI；MCP/HTTP 同名对应）

```bash
node <agent目录>/twinlink.mjs device-info --json   # 别名 devices
node <agent目录>/twinlink.mjs screenshot --out /tmp/twinlink.png
node <agent目录>/twinlink.mjs open 微信 --json     # 别名 open-app；也可传包名
node <agent目录>/twinlink.mjs tap <x> <y> --json
node <agent目录>/twinlink.mjs swipe <x1> <y1> <x2> <y2> --json
node <agent目录>/twinlink.mjs input "文字" --json
node <agent目录>/twinlink.mjs key back|home|recents --json
node <agent目录>/twinlink.mjs file-push <本地文件> [/sdcard/Download/名] --json  # 别名 push
node <agent目录>/twinlink.mjs file-pull <手机路径> <本地路径或目录> --json        # 别名 pull
node <agent目录>/twinlink.mjs notifications --json
```

## 铁律（每次操作手机都遵守）

1. **先查连接**：第一步永远先 `device-info`（或 `devices`），不在线就停。
2. **每步截图确认**：`screenshot` 看清当前画面 → 做一个动作 → 再
   `screenshot` 确认结果对了 → 下一步。找不到目标就停下来问用户，
   不要乱点、不要连点猜。
3. **拟人化不要关**：协议层默认点击 ±8px 偏移、滑动曲线变速、动作间
   随机停顿 300–1200ms。不要传 `humanize:false` / `--no-humanize`
   （仅用户明确要求精确点击时例外）。也不要高频连发请求模拟脚本——
   一步一确认，节奏像真人。
4. **危险操作先确认**：删除、支付/转账、发布/发送、覆盖文件、电源长按——
   先停下来向用户说明要做什么、等用户点头，再带 `confirm:true`
   （CLI `--confirm`）执行。协议层对这类操作返回 409
   `confirmation_required`，收到就去问用户，不要自己加 confirm 绕过。
   裸坐标 tap 点到「删除/支付/发布」按钮同理：点之前先判断这个按钮是
   干什么的，危险的先问。
5. **坐标以截图为准**：tap/swipe 坐标是屏幕物理像素（device-info 里有
   屏幕尺寸）。截图与物理像素同尺寸，直接量像素位置。
6. **不碰凭据**：不读取、不记录密码；验证码只用于用户当次授权的登录，
   token 不外传。

## 常用流程

- **看数据/消息**：device-info → open（如 `微信`）→ 等 1–2 秒 →
  screenshot → 按画面 tap/swipe 导航 → 汇总汇报，附最后一张截图结论。
- **输入文本**：先 tap 输入框聚焦 → input 文本 → screenshot 确认输入
  成功（中文等非 ASCII 部分机型可能被丢弃，返回带 warning 时更要截图
  核对；失败就告诉用户，别假装输入了）。发送按钮属于危险操作，先确认。
- **传文件**：file-push（电脑→手机，phonePath 在 `/sdcard/` 之下，
  省略时默认 `/sdcard/Download/<文件名>`）、file-pull（手机→电脑，
  本地给目录时自动补文件名）。覆盖已有文件需用户确认后 confirm。
- **读通知**：notifications（需手机与 TwinLink 伴侣配对同步；返回空+
  说明时如实告诉用户，不要编造通知内容）。
- **返回/主页**：key back / key home；卡住时先 back，不要乱按 power。

## 失败处理

- 链接打不开 / skill 文件找不到：按「第 0 步」走本地随包路径；本地也
  没有就如实告诉用户先装 TwinLink，不要编造已安装。
- `device_offline` / `adb_missing`：停下来报告，按错误信息里的提示让
  用户处理，不要反复重试超过 2 次。
- HTTP 401：token 不对，读 `~/.twinlink/agent-token` 或跑 CLI `token`；
  服务没起时 CLI 会自动拉起，纯 HTTP 接入先跑一次 CLI 任意命令或
  `node <agent目录>/server.mjs`。
- `confirmation_required`（409）：向用户确认，点头后带 confirm 重发。
- `app_not_found` / `ambiguous_app`：改传 package 包名，或问用户全名。
- 截图失败：可能锁屏/息屏，请用户亮屏解锁后再试。
- 动作后画面没变：先截图确认，不要在同一坐标连点；换思路或问用户。

## 汇报

做完向用户汇报：做了什么、结果如何、最后一张截图看到什么。
没做成如实说卡在哪一步、需要用户做什么，不要粉饰。
