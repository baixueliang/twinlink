#!/usr/bin/env bash
# TwinLink 安卓伴侣 —— 模拟器冒烟：装 APK、启动不断言崩溃、配对界面可见、
# 通知监听授权按钮能跳系统设置页。CI（.github/workflows/android.yml）与本地共用。
#
# 用法：emulator-smoke.sh <api-level> [apk-path] [screenshot-path]
# 前提：adb 已连接一台已启动（或正在启动）的模拟器/设备。
set -euo pipefail

API_LEVEL="${1:?用法: emulator-smoke.sh <api-level> [apk] [screenshot]}"
APK="${2:-app/build/outputs/apk/debug/app-debug.apk}"
SCREENSHOT="${3:-../docs/screenshots/emu-api${API_LEVEL}.png}"
PKG="com.twinlink.companion"
ADB="${ADB:-adb}"

echo "== 等待设备与开机完成 (API $API_LEVEL) =="
"$ADB" wait-for-device
for i in $(seq 1 60); do
  if [ "$("$ADB" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = "1" ]; then
    echo "boot_completed=1"; break
  fi
  if [ "$i" = 60 ]; then echo "模拟器开机超时"; exit 1; fi
  sleep 5
done
"$ADB" shell input keyevent 82 >/dev/null 2>&1 || true # 解锁锁屏

echo "== 安装 APK: $APK =="
"$ADB" install -r -g "$APK"

echo "== 启动 MainActivity =="
"$ADB" logcat -c || true
"$ADB" shell am start -n "$PKG/.ui.MainActivity"
sleep 5

PID="$("$ADB" shell pidof "$PKG" | tr -d '\r')"
if [ -z "$PID" ]; then
  echo "启动后进程不存在，疑似崩溃。logcat 摘录："
  "$ADB" logcat -d | grep -A 20 -E "AndroidRuntime|FATAL" | head -n 60 || true
  exit 1
fi
echo "进程存活 pid=$PID"

FOCUS="$("$ADB" shell dumpsys window windows | grep -E 'mCurrentFocus|mFocusedApp' | head -n 2 || true)"
echo "焦点窗口: $FOCUS"
echo "$FOCUS" | grep -q "$PKG" || { echo "前台不是 TwinLink"; exit 1; }

echo "== 断言配对界面文案 =="
"$ADB" shell uiautomator dump /sdcard/twinlink-ui.xml >/dev/null
UI_XML="$("$ADB" exec-out cat /sdcard/twinlink-ui.xml)"
echo "$UI_XML" | grep -q "TwinLink" || { echo "界面未见 TwinLink 标题"; exit 1; }
echo "$UI_XML" | grep -q "配对" || { echo "界面未见配对区块"; exit 1; }
# 配对码是 "123 456" 形式的大号数字
echo "$UI_XML" | grep -Eq 'text="[0-9]{3} [0-9]{3}"' || { echo "界面未见 6 位配对码"; exit 1; }
echo "配对界面 OK"

echo "== 截图: $SCREENSHOT =="
mkdir -p "$(dirname "$SCREENSHOT")"
"$ADB" exec-out screencap -p > "$SCREENSHOT"
[ -s "$SCREENSHOT" ] || { echo "截图为空"; exit 1; }

echo "== 通知监听授权：点按钮应跳系统设置 =="
# 从 UI 层级里找「去系统设置授权」按钮中心坐标（需先滚动到该区块）
"$ADB" shell input swipe 500 1600 500 600 300
sleep 1
"$ADB" shell uiautomator dump /sdcard/twinlink-ui2.xml >/dev/null
COORDS="$("$ADB" exec-out cat /sdcard/twinlink-ui2.xml | python3 -c '
import re, sys
xml = sys.stdin.read()
for node in re.findall(r"<node[^>]*>", xml):
    if "去系统设置授权" in node:
        m = re.search(r"bounds=\"\[(\d+),(\d+)\]\[(\d+),(\d+)\]\"", node)
        if m:
            x1, y1, x2, y2 = map(int, m.groups())
            print((x1 + x2) // 2, (y1 + y2) // 2)
            break
')"
if [ -z "$COORDS" ]; then
  echo "未找到通知授权按钮（可能需更多滚动），再滚一次重试"
  "$ADB" shell input swipe 500 1600 500 600 300
  sleep 1
  "$ADB" shell uiautomator dump /sdcard/twinlink-ui2.xml >/dev/null
  COORDS="$("$ADB" exec-out cat /sdcard/twinlink-ui2.xml | python3 -c '
import re, sys
xml = sys.stdin.read()
for node in re.findall(r"<node[^>]*>", xml):
    if "去系统设置授权" in node:
        m = re.search(r"bounds=\"\[(\d+),(\d+)\]\[(\d+),(\d+)\]\"", node)
        if m:
            x1, y1, x2, y2 = map(int, m.groups())
            print((x1 + x2) // 2, (y1 + y2) // 2)
            break
')"
fi
[ -n "$COORDS" ] || { echo "仍未找到通知授权按钮"; exit 1; }
# shellcheck disable=SC2086
"$ADB" shell input tap $COORDS
sleep 3
FOCUS2="$("$ADB" shell dumpsys window windows | grep -E 'mCurrentFocus|mFocusedApp' | head -n 2 || true)"
echo "点击后焦点窗口: $FOCUS2"
echo "$FOCUS2" | grep -qi "settings" || { echo "未跳到系统设置页"; exit 1; }
echo "通知监听设置页跳转 OK"
"$ADB" shell input keyevent 4 # 返回

echo "== 崩溃检查 =="
if "$ADB" logcat -d | grep -q "FATAL EXCEPTION"; then
  echo "logcat 发现 FATAL EXCEPTION"; "$ADB" logcat -d | grep -A 15 "FATAL EXCEPTION" | head -n 40
  exit 1
fi
echo "冒烟通过 (API $API_LEVEL)"
