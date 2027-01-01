#!/bin/bash
# TwinLink macOS 逐页离线预览截图（在 Mac 上跑，不连真手机、不装机）。
# 用法：cd macos && ./tests/preview-screenshots.sh
# 产物：../docs/screenshots/iconoir-mac-{connection,mirror,send,sync,settings}.png
#       + iconoir-mac-{onboarding,mirror-bar}.png（引导弹窗/投屏底部栏）
# 图标为 Iconoir 主/Lucide 补位语义图标（docs/icon-mapping.md）。
# 验收：逐页看按钮单行不换行不挤压、placeholder 完整不截断；
#       同步页无新手引导入口、投屏页无与底部栏重复的快捷控制。
set -euo pipefail
cd "$(dirname "$0")/.."
OUT_DIR="../docs/screenshots"
BIN="$(mktemp -d)/twinlink-preview"
mkdir -p "$OUT_DIR"
swiftc -parse-as-library -warnings-as-errors -O -o "$BIN" Sources/*.swift
names=(connection mirror send sync settings)
for tab in 0 1 2 3 4; do
  PHONELINK_PREVIEW="$OUT_DIR/iconoir-mac-${names[$tab]}.png" \
  PHONELINK_PREVIEW_TAB="$tab" "$BIN"
  echo "已生成 $OUT_DIR/iconoir-mac-${names[$tab]}.png"
done
PHONELINK_PREVIEW="$OUT_DIR/iconoir-mac-sync-hint.png" \
PHONELINK_PREVIEW_TAB=3 PHONELINK_PREVIEW_SYNC_HINT=1 "$BIN"
echo "已生成 $OUT_DIR/iconoir-mac-sync-hint.png"
PHONELINK_PREVIEW="$OUT_DIR/iconoir-mac-onboarding.png" \
PHONELINK_PREVIEW_ONBOARDING=1 "$BIN"
echo "已生成 $OUT_DIR/iconoir-mac-onboarding.png"
PHONELINK_PREVIEW="$OUT_DIR/iconoir-mac-mirror-bar.png" \
PHONELINK_PREVIEW_BAR=1 "$BIN"
echo "已生成 $OUT_DIR/iconoir-mac-mirror-bar.png"
