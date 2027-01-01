#!/bin/bash
# 网页版随包：把 adb/scrcpy(+动态库)/agent/skill 放进 web/tools 与 web/agent，
# 做到解压即用、不依赖 brew/系统预装（node 本身是网页版运行前提，随包 node 供 agent 服务用）。
# macOS 上复用 macos/bundle-tools.sh 的动态库收集逻辑（简化版）；Windows 请用
# windows/scripts/fetch-tools.ps1 下载官方包后把 tools/ 拷到 web/tools/。
set -euo pipefail
cd "$(dirname "$0")"
ROOT=".."
mkdir -p tools/lib agent skills/twinlink
ADB_SRC="${ADB_SRC:-$(command -v adb || echo /opt/homebrew/bin/adb)}"
SCRCPY_SRC="${SCRCPY_SRC:-$(command -v scrcpy || echo /opt/homebrew/bin/scrcpy)}"
NODE_SRC="${NODE_SRC:-$(command -v node || echo /usr/local/bin/node)}"
rm -f tools/adb tools/scrcpy tools/node
cp -L "$ADB_SRC" tools/adb; cp -L "$SCRCPY_SRC" tools/scrcpy
chmod +w tools/adb tools/scrcpy
for srv in "$(dirname "$SCRCPY_SRC")/../share/scrcpy/scrcpy-server" \
           "$(dirname "$SCRCPY_SRC")/scrcpy-server" \
           /opt/homebrew/share/scrcpy/scrcpy-server; do
  if [ -f "$srv" ]; then cp -L "$srv" tools/scrcpy-server; break; fi
done
if [ ! -f tools/scrcpy-server ]; then
  echo "警告：没找到 scrcpy-server jar，自建一体投屏不可用（原生窗口仍可用）。请确认 scrcpy 安装完整后重跑打包" >&2
fi
if lipo -info "$NODE_SRC" 2>/dev/null | grep -q "are:"; then
  lipo "$NODE_SRC" -thin "$(uname -m)" -output tools/node
else
  cp -L "$NODE_SRC" tools/node
fi
chmod +x tools/adb tools/scrcpy tools/node
collect() {
  otool -L "$1" | tail -n +2 | awk '{print $1}' | while read -r dep; do
    case "$dep" in
      /opt/homebrew/*|/usr/local/*)
        base="$(basename "$dep")"
        if [ ! -f "tools/lib/$base" ]; then
          cp -L "$dep" "tools/lib/$base"; chmod +w "tools/lib/$base"
          collect "tools/lib/$base"
        fi ;;
    esac
  done
}
collect tools/scrcpy
for f in tools/scrcpy tools/lib/*.dylib; do
  [ -e "$f" ] || continue
  if [ "$f" != "tools/scrcpy" ]; then
    install_name_tool -id "@loader_path/$(basename "$f")" "$f" 2>/dev/null || true
  fi
  otool -L "$f" | tail -n +2 | awk '{print $1}' | while read -r dep; do
    case "$dep" in
      /opt/homebrew/*|/usr/local/*)
        if [ "$f" = "tools/scrcpy" ]; then
          install_name_tool -change "$dep" "@loader_path/lib/$(basename "$dep")" "$f"
        else
          install_name_tool -change "$dep" "@loader_path/$(basename "$dep")" "$f"
        fi ;;
    esac
  done
done
# 手机 App 随包 APK：一键推送安装/下载入口用（源头是仓库根安卓构建产物）。
mkdir -p companion
if [ -f "$ROOT/TwinLink-companion-debug.apk" ]; then
  cp "$ROOT/TwinLink-companion-debug.apk" companion/TwinLink-companion.apk
else
  echo "警告：仓库根没有 TwinLink-companion-debug.apk，随包 APK 缺失（一键推送不可用）" >&2
fi
cp "$ROOT"/agent/*.mjs agent/
cp "$ROOT/skills/twinlink/SKILL.md" skills/twinlink/
cp "$ROOT/windows/THIRD_PARTY_NOTICES.md" tools/ 2>/dev/null || true
codesign --force --sign - tools/adb tools/scrcpy tools/node tools/lib/*.dylib 2>/dev/null || true
echo "网页版随包完成：web/tools + web/agent + web/skills"
du -sh tools agent skills
