# TwinLink Agent 协议层

零依赖 Node（>= 18），四端共用。完整协议见 `../docs/agent-protocol.md`，
Agent 操作守则见 `../skills/twinlink/SKILL.md`。

| 文件 | 作用 |
|---|---|
| `core.mjs` | 协议核心：adb 执行、拟人化、危险确认、token、参数校验 |
| `server.mjs` | HTTP 服务 `127.0.0.1:49323`，Bearer 鉴权 |
| `twinlink.mjs` | CLI（无服务自动拉起，`--direct` 直连 adb） |
| `mcp.mjs` | MCP server（stdio JSON-RPC，工具 `twinlink_*`） |
| `tests/agent.test.mjs` | 单测（mock adb）：`node --test agent/tests/agent.test.mjs` |
