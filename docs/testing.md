# TwinLink 测试指南

除真机外能自动跑的测试都在这里：四端单测、覆盖率、压力测试、CI。
真机验收单独走 [真机测试清单.md](真机测试清单.md)，本文不替代它。

## 一、各端怎么跑

| 端 | 命令（在对应目录） | 覆盖什么 | 数量* |
|---|---|---|---|
| Web 前端 | `cd web && npm ci && npm test` | Vitest：adb 命令拼接/解析、连接状态机、代理、二维码、设置、bridge HTTP 层 | 74 |
| Web 后端 | `cd web && npm run test:server` | `node --test`：路由、鉴权（token/Host/Origin）、命令白名单与路径校验、上传/下载、静态服务、假 adb/scrcpy 全链路 | 41 |
| Web 全量 | `cd web && npm run test:all` | 上面两套一起 | 78 |
| Windows 前端 | `cd windows && npm ci && npm test` | Vitest：与 Web 共用的纯逻辑（状态机/命令拼接/解析/代理/设置） | 67 |
| Windows Rust | `cd windows/src-tauri && cargo test` | 命令白名单等 Rust 单测（需 Windows 或装了对应工具链的环境；CI 在 windows runner 跑） | 2 |
| macOS | `cd macos && ./build.sh` | swiftc 编译 + 组装 .app + adhoc 签名（编译即检查，无 Swift 单测，见「未覆盖项」） | — |
| 伴侣接收端 | `python3 macos/companion-receiver/receiver.py --selftest` | 内置模拟手机：配对（对/错码）、通知、剪贴板、文件、token 拒绝、文件名清洗、局域网判断 | 12 项 |
| Android | `cd android && ./gradlew testDebugUnitTest` | 协议编解码、配对、验证码提取、通知过滤、HTTP 解析（需 Android SDK 34 + JDK 17；CI 见 android.yml） | 60 |

\* 数量为 2026-12-31 本机实测基线，后续增删以实际运行输出为准。

类型与风格检查：`npm run typecheck`、`npm run lint`（web / windows 均有）。

## 二、假 adb 场景

不接真手机也能测连接/文件/投屏链路，靠三层假工具：

1. **仓库级假 adb**：`tests/mock-adb/`（由并行工作提供与维护）——模拟
   `adb devices` / 配对 / 连接 / shell 等输出，供各端集成测试共用；
   具体场景与用法见该目录内说明。
2. **后端单测内置假工具**：`web/tests/server.test.mjs` 在临时目录生成假
   adb/scrcpy 脚本，测超时 kill、scrcpy 起停、run 白名单等。
3. **压力测试内置假工具**：`web/tests/stress/stress.mjs` 同理（见下节）。

原则：假工具只模拟输出格式与时序，不模拟真机行为；凡涉及真机固件、
无线调试配对、投屏画面的结论，必须回到真机清单验证。

## 三、压力测试（Web 后端）

```bash
cd web
npm run stress          # 默认规模
npm run stress:quick    # CI 用的小规模
# 自定义规模：
STRESS_CYCLES=200 STRESS_CONCURRENCY=100 STRESS_ROUNDS=20 \
STRESS_FILES=200 STRESS_MEMORY_REQUESTS=10000 npm run stress
```

脚本在临时目录写假 adb/scrcpy（`/bin/sh`，避免 Node 假工具的启动开销
污染延迟数字），以子进程起真服务（目录全指向临时目录，不碰真手机与
桌面/下载），跑四组并输出成功率与 p50/p95/p99/max，末尾一行
`SUMMARY_JSON` 供 CI 抓取。限 Linux/macOS。

| 组 | 做什么 |
|---|---|
| connect-loop | 反复「tool-status → adb devices → scrcpy 状态」，周期性起停假 scrcpy，并发半截请求后粗暴断开 socket，验证服务存活 |
| file-loop | 连续上传（0B–1MB 循环）→ 下载回读校验 SHA-256 → 建目录 → 清理 |
| concurrency | 50 并发 × 8 轮混合接口（dirs/tool-status/scrcpy 状态/adb devices/proxy） |
| memory | 预热后 3000 请求分批打，逐批采服务子进程 RSS，看净增与斜率粗查泄漏 |

退出码：任一组成功率 < 99.5%、文件校验不一致、或 RSS 净增 > 80MB 时为 1。

2026-12-31 本机（Linux 云机）默认规模实测：

| 组 | 总量 | 成功率 | p50 | p95 | p99 |
|---|---|---|---|---|---|
| connect-loop | 60 | 100% | 6.6ms | 21.4ms | 55.8ms |
| file-loop | 60 | 100% | 6.9ms | 58.9ms | 65.8ms |
| concurrency | 400 | 100% | 14.1ms | 76.9ms | 93.9ms |
| memory | 3000 | 100% | 1.5ms | 4.9ms | 14.1ms |

内存：RSS 89.8MB → 90.7MB（Δ0.9MB，斜率 0.25MB/千请求），无泄漏迹象。

## 四、长稳（soak）

```bash
node tests/soak/soak.mjs --quick       # 约 60 秒冒烟
node tests/soak/soak.mjs --minutes 30  # 真长稳（默认 30 分钟）
```

假 adb/scrcpy + 假手机伴侣 + 真网页版后端，低频循环验连接重连、
投屏起停、发送、同步 ping 与内存/进程/fd 泄漏，报告落
`tests/soak/reports/`（不入库）。与上节 stress 互补：stress 压吞吐，
soak 验不漏不崩能自愈。真机出画/保活/小时级真机长稳未验，
见 [tests/soak/README.md](../tests/soak/README.md)。

## 五、覆盖率

```bash
cd web && npm run coverage           # 前端 Vitest + v8，报告在 web/coverage/
cd web && npm run coverage:server    # 后端 node --experimental-test-coverage
cd windows && npm run coverage       # 前端 Vitest + v8，报告在 windows/coverage/
```

前端覆盖率含 `src/app.ts` 全量统计（不把未测的 UI 层藏起来），所以
「全量」数字低、「lib 纯逻辑层」才是单测真正守住的部分，两者都列：

| 范围 | 行 | 分支 | 备注 |
|---|---|---|---|
| Web 前端全量（覆盖率实测于 51 测时，现 74 测） | 26.8% | 25.6% | app.ts / ui/dom.ts 为 0（DOM 交互层） |
| Web 前端 `src/lib` | 79.7% | 70.1% | bridge.ts 55.5% 最低（HTTP 异常路径） |
| Web 后端 `server/`（覆盖率实测于 27 测时，现 41 测） | 90.5% | 77.3% | api.mjs 82.9% 最低（错误兜底分支） |
| Windows 前端全量（覆盖率实测于 39 测时，现 67 测） | 23.1% | 23.0% | app.ts / ui/dom.ts / bridge.ts 为 0 |
| Windows 前端 `src/lib` | 77.2% | 63.5% | bridge.ts 0%（Tauri invoke 层未 mock） |

安卓与 Mac 本机跑不了覆盖率（如实说明替代口径）：

- **Android**：60 个单元测试守协议层（编解码/配对/验证码/过滤/HTTP 解析）；
  UI、通知监听、保活等系统行为靠真机清单。需要数字时在装了 SDK 的
  环境跑 JaCoCo（`./gradlew testDebugUnitTest jacocoTestReport`，需先加插件）。
- **macOS Swift**：无单测 target，靠 `build.sh` 编译 + 真机清单；
  接收端 Python 自测 12 项守协议链路。补 Swift 单测需先拆 SPM 包结构。
- **Windows Rust**：2 个单测守命令白名单；覆盖率需 `cargo llvm-cov`
  （CI 未接入，见未覆盖项）。

## 六、CI

| 工作流 | 负责 | 触发 |
|---|---|---|
| `.github/workflows/ci.yml` | web（ubuntu：typecheck/lint/前端+后端单测与覆盖率/压力 quick，覆盖率上传 artifact）、windows 前端（ubuntu：typecheck/lint/单测+覆盖率）、windows Rust（windows runner：cargo test + clippy，不打包）、macos（macos-14：build.sh 构建+签名校验、接收端自测） | push/PR 改动 web/windows/macos，或手动 |
| `.github/workflows/build-windows.yml` | Windows NSIS/MSI 打包并上传安装包（原有，ci.yml 不重复打包） | push/PR 改动 windows，或手动 |
| `.github/workflows/android.yml` | 安卓单测 + APK 构建 | 见该文件 |

本地校验工作流语法：`actionlint .github/workflows/*.yml`
（2026-12-31 已用 actionlint 1.7.7 校验 ci.yml 与 build-windows.yml，无报错；
YAML 亦经 Python yaml 解析通过）。

## 七、未覆盖项（已知缺口）

- **UI 交互层**：两端 `src/app.ts`、`src/ui/dom.ts`、`src/main.ts` 覆盖率 0，
  无 DOM/E2E 测试；靠真机/真浏览器人工验收。后续可加 jsdom/happy-dom 组件测。
- **Windows bridge.ts**：Tauri invoke 层 0 覆盖，需 mock `@tauri-apps/api`。
- **macOS Swift**：无单测；连接状态机、命令拼接等逻辑只靠编译与真机。
- **Android 系统行为**：通知监听、后台保活、剪贴板权限等无仪器测试，
  靠真机清单；覆盖率数字未产出（无 JaCoCo 配置）。
- **Rust 覆盖率**：未接 cargo llvm-cov；clippy 在 CI 首跑结果待确认。
- **真机链路**：无线调试配对、scrcpy 投屏画面/声音、录屏收尾、文件往返
  的真实时序，假 adb 测不了，见 [真机测试清单.md](真机测试清单.md)。
- **压力边界**：未测大文件（>100MB）上传、真机小时级长稳（soak 脚本已备、
  本地只跑过分钟级假工具轮次，见上节）、
  局域网模式（token）下的并发；默认规模是冒烟级，深度压测用环境变量放大。
