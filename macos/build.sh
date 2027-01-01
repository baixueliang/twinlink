#!/bin/bash
# TwinLink macOS 构建：swiftc 编译 + 组装 .app + adhoc 签名（仅本机使用）。
set -euo pipefail
cd "$(dirname "$0")"
APP="build/TwinLink.app"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp TwinLink.icns "$APP/Contents/Resources/AppIcon.icns"
# DeprecatedDeclaration 降级：SDK27 把 AVAssetWriter 旧 API 标废弃，
# 新 receiver API 需 macOS26，App 最低 macOS15 录屏分流仍走旧 API。
swiftc -parse-as-library -warnings-as-errors -Wwarning DeprecatedDeclaration -target arm64-apple-macos15.0 -O -o "$APP/Contents/MacOS/TwinLink" Sources/*.swift
cat > "$APP/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleName</key><string>TwinLink</string>
<key>CFBundleDisplayName</key><string>TwinLink</string>
<key>CFBundleIdentifier</key><string>com.twinlink.desktop</string>
<key>CFBundleExecutable</key><string>TwinLink</string>
<key>CFBundleIconFile</key><string>AppIcon</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>0.1.0</string>
<key>LSMinimumSystemVersion</key><string>15.0</string>
<key>NSHighResolutionCapable</key><true/>
<key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
<key>NSLocalNetworkUsageDescription</key><string>发现并连接同一局域网内的手机，同步通知与剪贴板。</string>
<key>NSBonjourServices</key><array><string>_twinlink._tcp</string><string>_adb-tls-pairing._tcp</string><string>_adb-tls-connect._tcp</string></array>
</dict></plist>
PLIST
# 全部运行时依赖随包（adb/scrcpy+动态库/node/agent/skill/receiver），装一个 App 就能用
bash bundle-tools.sh "$APP" ..
echo "构建完成：$APP"
