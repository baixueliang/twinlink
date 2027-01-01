# 假 adb / scrcpy（mock-adb）

不碰真手机就能测连接、掉线、配对、传输、投屏等全流程的假工具。
零依赖，只需 Node >= 18。输出形态尽量复刻真 adb/scrcpy 的文案与退出码
（包括 `adb connect` 失败退出码仍为 0 这个历史怪癖，前端靠文案判断）。

## 文件

| 文件 | 用途 |
|---|---|
| `mock-tool.mjs` | 单文件实现，按可执行文件名（adb/scrcpy）或 `TWINLINK_MOCK_TOOL` 分发 |
| `mock-adb.mjs` / `mock-scrcpy.mjs` | 薄包装，`node mock-adb.mjs devices -l` 直接跑（跨平台，Windows 测试走这条） |
| `install.mjs` | `installMockTools(dir)`：把实现复制成 `dir/bin/adb`、`dir/bin/scrcpy` 并准备配置/日志/状态文件，供后端集成测试指向 |
| `mock-adb.test.mjs` | mock 自身的测试：`node --test tests/mock-adb/mock-adb.test.mjs` |

## 三种用法

直接跑（手动验证、Windows 前端测试）：

```bash
TWINLINK_MOCK_SCENARIO=unauthorized node tests/mock-adb/mock-adb.mjs devices -l
```

给网页版后端用（文件名必须是 adb/scrcpy，先装到临时目录）：

```js
import { installMockTools } from "../../tests/mock-adb/install.mjs";
const mock = installMockTools(tmpDir, { config: { scenario: "online" } });
const app = createApp({ dirs, env: mock.env(), platform: "linux" });
mock.setConfig({ scenario: "dropped" }); // 改配置文件即切换场景，服务不用重启
const calls = mock.readLog();            // 断言调用参数
```

手动起网页版服务联调：

```bash
node -e "import('./tests/mock-adb/install.mjs').then(m=>console.log(m.installMockTools('/tmp/twinlink-mock').env()))"
# 把打印出的 TWINLINK_ADB / TWINLINK_SCRCPY / TWINLINK_MOCK_* 设进环境后
# cd web && node server/index.mjs
```

## 场景预设（`TWINLINK_MOCK_SCENARIO` 或配置 `scenario`）

| 场景 | 行为 |
|---|---|
| `online`（默认） | Wi-Fi 设备在线，mdns 有配对+连接服务，pair/connect/push/pull/install/shell 全成功，scrcpy 长驻 |
| `usb-online` | USB 设备在线，无 mdns |
| `empty` / `dropped` | devices 空、mdns 空（掉线） |
| `unauthorized` | 设备未授权，shell 报 `error: device unauthorized` |
| `offline` | 设备 offline，shell 报 `error: device offline` |
| `multi` | USB + Wi-Fi + unauthorized + offline 四台并存 |
| `timeout` | 每条命令先睡 30 秒（可用配置 `delayMs` 改小） |
| `garbled` | devices/shell 输出非法 UTF-8 字节、控制字符与截断行 |
| `daemon-fail` | devices 报 daemon 连不上、退出码 1 |
| `ip-changed` | mdns 第一次给旧 IP（connect 被拒），之后给新 IP（connect 成功并出现在 devices） |
| `pair-fail` / `connect-fail` | 配对/连接失败文案 |
| `push-interrupt` / `pull-interrupt` / `transfer-interrupt` | 传输到一半 Broken pipe、退出码 1；pull 会留下半截文件 |
| `install-fail` | `Failure [INSTALL_FAILED_VERSION_DOWNGRADE]` |
| `shell-fail` | shell 一律 `error: device offline`、退出码 1 |
| `flaky` | devices 依次返回 在线 → 空 → unauthorized → 在线（需状态文件推进） |
| `huge-output` | shell 输出 17MB（测后端输出上限） |
| `scrcpy-exit-immediately` | scrcpy 启动后立刻报错退出（退出码 1） |
| `scrcpy-ignore-sigterm` | scrcpy 忽略 SIGTERM/SIGINT（测强杀兜底，只记日志） |

## 配置（文件 `TWINLINK_MOCK_CONFIG` 或内联 `TWINLINK_MOCK_CONFIG_JSON`）

优先级：场景预设 < 配置文件字段 < 环境变量
（`TWINLINK_MOCK_SCENARIO` 覆盖配置里的 `scenario`，
`TWINLINK_MOCK_DELAY_MS` 覆盖 `delayMs`）。
配置文件每次调用现读，改文件即可在同一服务下模拟掉线→重连。

```jsonc
{
  "scenario": "online",
  "delayMs": 0,                       // 每条命令先睡这么久
  "devices": [{ "serial": "192.168.1.10:37123", "state": "device",
                "model": "Demo_Phone", "product": "demo" }],
  "devicesSequence": [[/*第1次 devices*/], [/*第2次，之后重复最后一项*/]],
  "mdns": [{ "name": "adb-mock123", "type": "_adb-tls-connect._tcp",
             "address": "192.168.1.10:40001" }],
  "mdnsSequence": [[/*同上*/]],
  "pair":    { "result": "success|fail", "expectedCode": "123456",
               "stdout": "...", "stderr": "...", "code": 1, "delayMs": 0 },
  "connect": { "result": "success|fail", "failAddresses": ["192.168.1.10:40001"],
               "stdout": "...", "code": 0, "delayMs": 0 },
  "push":    { "result": "success|interrupt", "code": 1, "delayMs": 0 },
  "pull":    { "result": "success|interrupt", "code": 1, "delayMs": 0 },
  "install": { "result": "success|fail", "code": 1 },
  "shell":   { "result": "success|fail", "battery": 86 },
  "scrcpy":  { "result": "run|exit-immediately|ignore-sigterm",
               "exitCode": 1, "delayMs": 10, "stderr": "..." },
  "strictSerial": true,   // -s 指向不存在/未授权/offline 设备时按真 adb 报错
  "stateful": true,       // connect 成功的地址并入后续 devices 输出
  "overrides": {          // 按子命令整体替换输出（devices/shell/pair/...）
    "shell": { "stdout": "...", "stderr": "...", "code": 0, "delayMs": 0,
               "stdoutBytes": 1048576 }
  }
}
```

## 调用记录与状态

- `TWINLINK_MOCK_LOG=<文件>`：每次调用追加一行 JSON
  `{ts, pid, tool, argv, scenario, sub, serial}`，scrcpy 另有
  `event:"start"`（含 `adbEnv`，可断言后端注入的 ADB 环境变量）与
  `event:"signal"`。记录在执行前落盘，超时被 kill 也留痕。
- `TWINLINK_MOCK_STATE=<文件>`：保存序列计数与 connect/pair 结果。
  没设时序列停在第一项、连接不留痕。状态文件读写不做并发保护，
  并发调用同一 mock 时计数可能互相覆盖（测试里串行调用即可）。

## 覆盖的命令

adb：`devices -l`、`mdns services`、`pair`、`connect`、`disconnect`、
`version`、`kill-server`/`start-server`、`-s <serial> shell ...`
（dumpsys battery、df、pm list packages、stat 脚本、ls、monkey、
settings get/put、am start、input keyevent、rm/mv/mkdir、cmd vibrator、
echo 等）、`push`（源文件不存在报错）、`pull`（真写目标文件，中断留半截）、
`install -r`。未知子命令报 `adb: unknown command`、退出码 1。

scrcpy：`--version`、长驻运行（SIGTERM/SIGINT 优雅退出）、
`--record <path>`（启动写占位、优雅退出追加 finalized 标记）、
立即退出、忽略信号。

## 平台限制

- POSIX（macOS/Linux）：`installMockTools` 复制出的 `bin/adb` 可直接执行。
- Windows：无扩展名脚本不能被 spawn 执行，`installMockTools` 额外写
  `adb.cmd`/`scrcpy.cmd` 供手动调用；自动化测试请用
  `node mock-adb.mjs ...`（`windows/tests/mock-adb-scenarios.test.ts` 即如此），
  网页版后端集成测试（`web/tests/mock-adb-server.test.mjs`）在 POSIX 上跑。
