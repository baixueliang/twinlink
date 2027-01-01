#!/usr/bin/env node
/** 假 scrcpy 入口：实现见 mock-tool.mjs，场景/配置说明见 README.md。 */
process.env.TWINLINK_MOCK_TOOL = "scrcpy";
await import("./mock-tool.mjs");
