# 长稳（soak）/ 回归脚本

`soak.mjs`：可重复运行的长稳脚本，零依赖、Node >= 20，限 Linux/macOS
（假工具是 POSIX 脚本；Windows 在 WSL 或 CI ubuntu 跑）。

## 怎么跑

在仓库根目录：

```bash
node tests/soak/soak.mjs --quick          # 约 60 秒冒烟，快验/CI
node tests/soak/soak.mjs --minutes 30     # 默认真长稳 30 分钟
node tests/soak/soak.mjs --minutes 120    # 两小时
node tests/soak/soak.mjs --seconds 90 --interval 2 --out /tmp/soak-report
SOAK_MINUTES=30 node tests/soak/soak.mjs  # 环境变量同理，参数优先
```

报告写 `tests/soak/reports/<时间戳>/report.md` + `report.json`
（`reports/` 已 gitignore，不入库）；末尾一行 `SUMMARY_JSON` 供 CI 抓取。
退出码：任一组成功率 < 99%、文件校验不一致、RSS 净增 > 80MB、结束时
后代进程比基线多 >2、fd 多 >20、或出现僵尸进程时为 1。

## 每轮测什么

临时目录装假 adb/scrcpy（`tests/mock-adb`），子进程起真网页版后端
（目录全指向临时目录，不碰真手机/桌面/下载），脚本内再起假手机伴侣服务。
每轮（默认周期 5 秒，`--quick` 2 秒）依次：

| 组 | 内容 |
|---|---|
| reconnect | disconnect + 切 `dropped`（掉线）→ devices 为空 →（每 5 轮插 `unauthorized` 瞬态）→ 切 `online` → adb connect → devices 含设备 |
| mirror | 原生 scrcpy start → running=true → 保持 3 秒仍在 → stop → running=false |
| send | 上传 64KB → `/api/file` 回读校验 SHA-256 → adb push 到手机 Download → adb pull 占位核对；剪贴板桌面→手机、手机→桌面、通知入队后 events drain 核对 |
| sync-ping | GET 假手机 `/v1/ping` + 带 token 读桌面伴侣 `GET /v1/settings` |
| leak | 采后端 RSS / 后代进程数 / fd 数 / 僵尸数（Linux `/proc`，macOS ps 采 RSS、其余 n/a）；基线取第 3 轮（避开 JIT 预热），结束看净增与斜率 |

与 `web/tests/stress` 的区别：stress 是短时高并发压吞吐，soak 是低频
长时间循环验「不漏、不崩、能自愈」，两者互补。

## 未验（真机长稳）

本脚本跑满时长只证明「假工具 + 真后端」链路稳定，**不等于真机长稳已验**。
以下必须真机、目前未验时长（0 小时真机长稳记录）：

- 真机无线调试掉线后自动重连的真实时序（路由器重启、手机换 IP、锁屏省电）
- scrcpy 真画面出画：首帧时延、长时间帧率/花屏、熄屏投屏保持
  （假 scrcpy 无画面，mirror 组只验进程起停与状态合并）
- 安卓伴侣保活：锁屏/杀后台数小时后通知与 `/v1/ping` 是否仍通
  （各厂商省电策略不同，至少主力真机跑一夜）
- 真机文件往返字节一致（假 adb pull 只写占位内容，不回放 push 字节）
- Mac/Windows 桌面端进程的小时级内存趋势（本脚本只采网页版后端）

真机长稳建议跑法（老板真机在场时）：手机+Mac 同 Wi-Fi，投屏开着放
2 小时，期间每 15 分钟发一条通知/剪贴板、传一个文件，记录断线次数与
恢复时长；再锁屏放一夜看伴侣 ping 与通知。结果记回
[docs/真机测试清单.md](../../docs/真机测试清单.md) 的记录区。

## 本地实测基线

2027-01-01 Linux 云机（Node 24）：

- `--quick` 60 秒 14 轮：四组成功率 100%，RSS Δ-8.7MB（基线第 3 轮
  86.7MB → 78.0MB，短跑 GC 噪声大、斜率仅供参考），后代进程 Δ0、
  fd Δ0、僵尸 0。
- `--minutes 5` 300 秒 60 轮：四组成功率 100%（reconnect p95 1376ms、
  send p95 717ms、sync-ping p95 10ms、mirror p50 3020ms 含 3 秒保持），
  文件校验不一致 0，后代进程 Δ0、fd Δ1、僵尸 0；RSS 86.6MB → 94.5MB
  （Δ7.9MB，5 分钟内仍缓涨、未见平台期，外推斜率 80MB/小时不可靠）。
  是否真泄漏要跑 `--minutes 30` 以上看 RSS 是否走平，5 分钟下不了结论。

报告在 `reports/`（不入库），数字以当次运行输出为准。
