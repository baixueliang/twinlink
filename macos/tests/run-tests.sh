#!/bin/bash
# TwinLink macOS 测试：纯逻辑 + 投屏窗口生命周期回归。
# 纯逻辑只测命令拼接/输出解析；生命周期测试反复开/关自建投屏窗口
# （2026-12-31 过释放崩溃回归），不启动 App、不碰真手机。
# 用法：在 macos/ 目录执行 ./tests/run-tests.sh（需要 Xcode 命令行工具的 swiftc）。
set -euo pipefail
cd "$(dirname "$0")/.."
TMP="$(mktemp -d)"
swiftc -parse-as-library -warnings-as-errors -Wwarning DeprecatedDeclaration -target arm64-apple-macos15.0 -o "$TMP/twinlink-pure-logic-tests" \
  Sources/PureLogic.swift tests/PureLogicTests.swift
"$TMP/twinlink-pure-logic-tests"
swiftc -parse-as-library -warnings-as-errors -Wwarning DeprecatedDeclaration -target arm64-apple-macos15.0 -o "$TMP/twinlink-mirror-lifetime-tests" \
  Sources/PureLogic.swift Sources/AppIcon.swift Sources/MirrorWindow.swift \
  tests/MirrorWindowLifetimeTests.swift
"$TMP/twinlink-mirror-lifetime-tests"
