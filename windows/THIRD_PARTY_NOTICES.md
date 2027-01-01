# 第三方组件说明（Third-Party Notices）

TwinLink 双生（Windows 版）本体以 MIT 许可证开源（见 LICENSE）。安装包随包分发以下第三方工具，
它们各自的许可证不因随包分发而改变：

## scrcpy 5.1（投屏/录屏）

- 来源：Genymobile/scrcpy 官方发布包 `scrcpy-win64-v5.1.zip`
  （https://github.com/Genymobile/scrcpy/releases/tag/v5.1）
- SHA-256：`c605b06a5875f54dcceecc499dcee0eca0e3102ecfacf738660c12dbcbdc78d4`
  （与官方仓库 `doc/windows.md` 公布值一致，`scripts/fetch-tools.ps1` 构建时强制校验）
- 许可证：Apache License 2.0。随包保留其 `LICENSE.txt`（打包后为 `tools/scrcpy-LICENSE.txt`）。
- 随包文件：`scrcpy.exe`、`scrcpy-server` 及发布包自带的 DLL（SDL3、FFmpeg 系列、libusb 等，
  各自许可证见 scrcpy 仓库说明；FFmpeg 等组件的许可证文本随其上游分发）。

## adb（Android Debug Bridge）

- 来源：随 scrcpy 官方 Windows 发布包分发的 `adb.exe` 与 `AdbWinApi.dll` / `AdbWinUsbApi.dll`
  （即 Google Android SDK Platform-Tools 的二进制）。
- 许可证/条款：adb 是 Android SDK 的一部分，分发与使用受
  [Android SDK 条款](https://developer.android.com/studio/terms) 约束；其源码位于 AOSP，
  以 Apache License 2.0 为主。TwinLink 仅原样调用该二进制，不修改、不冒充其出品方。
- 如不希望使用随包 adb，可在应用「工具路径」里指定自己安装的 `adb.exe`。

## 前端与 Rust 依赖

- Tauri 2、Vite、TypeScript、qrcode 等依赖的许可证以各自仓库为准（多为 MIT / Apache-2.0），
  版本锁定在 `package-lock.json` 与 `src-tauri/Cargo.lock`。

## Node.js 22.22.3（Agent 协议服务运行时，随包）

- 来源：nodejs.org 官方发布 `win-x64/node.exe`
  （https://nodejs.org/dist/v22.22.3/win-x64/node.exe）
- SHA-256：`780f44f2c53c108bae261ada21a525b4bfe733c020ac85e41bfe94479090ac9b`
  （与官方 `SHASUMS256.txt` 一致，`scripts/fetch-tools.ps1` 构建时强制校验）
- 许可证：MIT（Node.js 本体）及所含第三方组件各自许可证，见
  https://github.com/nodejs/node/blob/main/LICENSE
- 用途：仅运行随包的 TwinLink agent 服务（`agent/server.mjs`），不修改、不冒充出品方。

## macOS / 网页版随包组件

macOS App 与网页版随包分发：adb（Android SDK Platform-Tools，条款同上）、
scrcpy 5.2（Apache-2.0）及其动态库（FFmpeg 系列、SDL3、libusb、x264/x265 等，
各自许可证见上游；FFmpeg 构建含 GPL 组件时按 GPL 分发对应源码获取方式见 FFmpeg 官网）、
Node.js（MIT，版本随打包机，macOS 为当前架构切片）。
打包脚本：`macos/bundle-tools.sh`、`web/bundle-tools.sh`。
