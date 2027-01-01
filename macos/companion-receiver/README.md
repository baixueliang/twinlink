# TwinLink 电脑端接收服务（参考实现）

Python 标准库实现，零依赖，macOS/Windows/Linux 均可跑。协议见 `../../docs/protocol.md`。

```bash
python3 receiver.py serve            # 终端1：启动接收服务
python3 receiver.py pair <手机IP> <6位配对码>   # 终端2：配对（手机 App 里看配对码）
python3 receiver.py send-clipboard   # 把电脑剪贴板发到手机（macOS）
python3 receiver.py send-file ~/Desktop/a.pdf
python3 receiver.py --selftest       # 协议自测（模拟手机全流程）
```

- 通知：弹 macOS 系统通知（验证码突出显示）；非 macOS 打印到终端。
- 剪贴板：写入 macOS 系统剪贴板（pbcopy）。
- 文件：存 `~/Downloads/TwinLink/`，重名自动加序号。
- 配对信息：`~/.twinlink-receiver.json`（权限 600，仅本机）。
