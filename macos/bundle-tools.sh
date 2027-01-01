#!/bin/bash
# 把全部运行时外部依赖打进 .app，做到装一个 App 就能用，不依赖 brew/系统预装：
#   tools/adb, tools/scrcpy, tools/scrcpy-server, tools/lib/*.dylib（scrcpy 动态库闭包，
#   install_name 改 @loader_path 相对引用）, tools/node（agent 服务运行时）
#   agent/*.mjs（Agent 协议服务）, skills/twinlink/SKILL.md, receiver/receiver.py
# 用法：bundle-tools.sh <App路径> [仓库根]。工具来源可用 ADB_SRC/SCRCPY_SRC/NODE_SRC 覆盖。
set -euo pipefail
APP="${1:?用法: bundle-tools.sh <App路径> [仓库根]}"
ROOT="${2:-$(cd "$(dirname "$0")/.." && pwd)}"
RES="$APP/Contents/Resources"
TOOLS="$RES/tools"
mkdir -p "$TOOLS/lib" "$RES/agent" "$RES/skills/twinlink" "$RES/receiver"

ADB_SRC="${ADB_SRC:-$(command -v adb || echo /opt/homebrew/bin/adb)}"
SCRCPY_SRC="${SCRCPY_SRC:-$(command -v scrcpy || echo /opt/homebrew/bin/scrcpy)}"
NODE_SRC="${NODE_SRC:-$(command -v node || echo /usr/local/bin/node)}"

rm -f "$TOOLS/adb" "$TOOLS/scrcpy" "$TOOLS/node"
cp -L "$ADB_SRC" "$TOOLS/adb"
cp -L "$SCRCPY_SRC" "$TOOLS/scrcpy"
chmod +w "$TOOLS/adb" "$TOOLS/scrcpy"
for srv in "$(dirname "$SCRCPY_SRC")/../share/scrcpy/scrcpy-server" \
           /opt/homebrew/share/scrcpy/scrcpy-server; do
  if [ -f "$srv" ]; then cp -L "$srv" "$TOOLS/scrcpy-server"; break; fi
done
# node：通用包只留当前架构切片，减小体积
if lipo -info "$NODE_SRC" 2>/dev/null | grep -q "are:"; then
  lipo "$NODE_SRC" -thin "$(uname -m)" -output "$TOOLS/node"
else
  cp -L "$NODE_SRC" "$TOOLS/node"
fi
chmod +x "$TOOLS/adb" "$TOOLS/scrcpy" "$TOOLS/node"

# scrcpy 动态库传递闭包：递归收集 /opt/homebrew 与 /usr/local 下的依赖
collect() {
  local f="$1"
  otool -L "$f" | tail -n +2 | awk '{print $1}' | while read -r dep; do
    case "$dep" in
      /opt/homebrew/*|/usr/local/*)
        local base; base="$(basename "$dep")"
        if [ ! -f "$TOOLS/lib/$base" ]; then
          cp -L "$dep" "$TOOLS/lib/$base"; chmod +w "$TOOLS/lib/$base"
          collect "$TOOLS/lib/$base"
        fi
        ;;
    esac
  done
}
collect "$TOOLS/scrcpy"

# 改 install_name 为包内相对引用：scrcpy 用 @loader_path/lib/，库之间用 @loader_path/
for f in "$TOOLS/scrcpy" "$TOOLS"/lib/*.dylib; do
  [ -e "$f" ] || continue
  if [ "$f" != "$TOOLS/scrcpy" ]; then
    install_name_tool -id "@loader_path/$(basename "$f")" "$f" 2>/dev/null || true
  fi
  otool -L "$f" | tail -n +2 | awk '{print $1}' | while read -r dep; do
    case "$dep" in
      /opt/homebrew/*|/usr/local/*)
        if [ "$f" = "$TOOLS/scrcpy" ]; then
          install_name_tool -change "$dep" "@loader_path/lib/$(basename "$dep")" "$f"
        else
          install_name_tool -change "$dep" "@loader_path/$(basename "$dep")" "$f"
        fi
        ;;
    esac
  done
done

# agent 服务 / skill / receiver 随包
cp "$ROOT"/agent/*.mjs "$RES/agent/"
cp "$ROOT/skills/twinlink/SKILL.md" "$RES/skills/twinlink/"
cp "$ROOT/macos/companion-receiver/receiver.py" "$RES/receiver/"
cp "$ROOT/windows/THIRD_PARTY_NOTICES.md" "$TOOLS/" 2>/dev/null || true
# 手机 App APK 随包（投屏已通一键推送安装）
cp "$ROOT/TwinLink-companion-debug.apk" "$RES/TwinLink-companion.apk" 2>/dev/null || echo "警告：随包 APK 缺失"

# adhoc 签名整包（改过 install_name 必须重签）
codesign --force --sign - "$TOOLS/adb" "$TOOLS/scrcpy" "$TOOLS/node" "$TOOLS"/lib/*.dylib 2>/dev/null || true
codesign --force --deep --sign - "$APP"
echo "随包完成：$APP"
du -sh "$APP" "$TOOLS" "$TOOLS/lib" 2>/dev/null
ls "$TOOLS" "$TOOLS/lib"
