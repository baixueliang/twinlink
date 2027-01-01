#!/usr/bin/env node
/**
 * TwinLink MCP server：stdio JSON-RPC 2.0（换行分隔），零依赖手写协议。
 *
 * 接入（Claude Code / Cursor 等）：把下面配置加进 MCP 配置——
 *   { "mcpServers": { "twinlink": {
 *       "command": "node", "args": ["<TwinLink目录>/agent/mcp.mjs"] } } }
 * stdio 本地进程即信任边界，进程内直连 adb，不走 HTTP/token；
 * 拟人化与危险确认规则与 HTTP API 完全一致（共用 core.mjs）。
 * 实现：initialize / ping / tools/list / tools/call。
 */
import readline from "node:readline";
import { pathToFileURL } from "node:url";
import { createAgentService, errorBody } from "./core.mjs";

const humanizeProp = {
  type: "boolean",
  description: "拟人化（偏移/曲线/停顿），默认 true，不要关；仅精确调试时传 false",
};
const confirmProp = {
  type: "boolean",
  description: "危险操作（支付/删除/发布/覆盖/电源长按）先向用户确认，确认后传 true",
};
const serialProp = { type: "string", description: "设备序列号，多台时指定" };

export const TOOLS = [
  {
    name: "twinlink_device_info",
    description: "查手机连接状态/型号/屏幕/电量。操作手机前先调这个确认在线。",
    inputSchema: { type: "object", properties: { serial: serialProp } },
    route: ["GET", "/agent/v1/device-info"],
  },
  {
    name: "twinlink_notifications",
    description: "读最近手机通知（伴侣配对同步的缓存，无配对时返回空+说明）。",
    inputSchema: { type: "object", properties: {} },
    route: ["GET", "/agent/v1/notifications"],
  },
  {
    name: "twinlink_screenshot",
    description: "截手机当前画面（PNG 图片）。每步操作后截图确认再下一步。",
    inputSchema: { type: "object", properties: { serial: serialProp } },
    route: ["POST", "/agent/v1/screenshot"],
  },
  {
    name: "twinlink_tap",
    description: "点击屏幕坐标（拟人化偏移±8px+随机停顿）。先截图确认坐标再点。",
    inputSchema: {
      type: "object",
      properties: {
        x: { type: "integer" }, y: { type: "integer" },
        humanize: humanizeProp, serial: serialProp,
      },
      required: ["x", "y"],
    },
    route: ["POST", "/agent/v1/tap"],
  },
  {
    name: "twinlink_swipe",
    description: "滑动（拟人化曲线变速）。durationMs 默认 350。",
    inputSchema: {
      type: "object",
      properties: {
        x1: { type: "integer" }, y1: { type: "integer" },
        x2: { type: "integer" }, y2: { type: "integer" },
        durationMs: { type: "integer" },
        humanize: humanizeProp, serial: serialProp,
      },
      required: ["x1", "y1", "x2", "y2"],
    },
    route: ["POST", "/agent/v1/swipe"],
  },
  {
    name: "twinlink_input",
    description: "向当前焦点输入文本。命中支付/删除/发布关键词需 confirm:true（先问用户）。",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string" },
        confirm: confirmProp, humanize: humanizeProp, serial: serialProp,
      },
      required: ["text"],
    },
    route: ["POST", "/agent/v1/input"],
  },
  {
    name: "twinlink_key",
    description: "按键：back/home/recents/power/volume-up/volume-down。power 长按需 confirm。",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", enum: ["back", "home", "recents", "power", "volume-up", "volume-down"] },
        longPress: { type: "boolean" },
        confirm: confirmProp, humanize: humanizeProp, serial: serialProp,
      },
      required: ["key"],
    },
    route: ["POST", "/agent/v1/key"],
  },
  {
    name: "twinlink_open_app",
    description: "打开应用：传 package 包名或 name 应用名（如 微信）。支付类应用需 confirm。",
    inputSchema: {
      type: "object",
      properties: {
        package: { type: "string" }, name: { type: "string" },
        confirm: confirmProp, humanize: humanizeProp, serial: serialProp,
      },
    },
    route: ["POST", "/agent/v1/open-app"],
  },
  {
    name: "twinlink_file_push",
    description: "传电脑文件到手机（phonePath 须在 /sdcard/ 之下，覆盖已有需 confirm）。",
    inputSchema: {
      type: "object",
      properties: {
        localPath: { type: "string" }, phonePath: { type: "string" },
        confirm: confirmProp, serial: serialProp,
      },
      required: ["localPath", "phonePath"],
    },
    route: ["POST", "/agent/v1/file-push"],
  },
  {
    name: "twinlink_file_pull",
    description: "从手机取文件到电脑（覆盖电脑已有文件需 confirm）。",
    inputSchema: {
      type: "object",
      properties: {
        phonePath: { type: "string" }, localPath: { type: "string" },
        confirm: confirmProp, serial: serialProp,
      },
      required: ["phonePath", "localPath"],
    },
    route: ["POST", "/agent/v1/file-pull"],
  },
];

/** 处理一条 JSON-RPC 消息；通知（无 id）返回 null。 */
export async function handleRpc(service, msg) {
  const { id, method, params } = msg ?? {};
  const reply = (result) => ({ jsonrpc: "2.0", id, result });
  const replyError = (code, message) => ({
    jsonrpc: "2.0", id, error: { code, message },
  });
  switch (method) {
    case "initialize":
      return reply({
        protocolVersion: params?.protocolVersion ?? "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "twinlink", version: "1.0.0" },
      });
    case "notifications/initialized":
    case "notifications/cancelled":
      return null;
    case "ping":
      return reply({});
    case "tools/list":
      return reply({
        tools: TOOLS.map(({ name, description, inputSchema }) => ({
          name, description, inputSchema,
        })),
      });
    case "tools/call": {
      const tool = TOOLS.find((t) => t.name === params?.name);
      if (!tool) return replyError(-32602, `未知工具：${params?.name}`);
      const args = params.arguments ?? {};
      try {
        const [httpMethod, apiPath] = tool.route;
        const result = await service.handle(httpMethod, apiPath, args);
        if (tool.name === "twinlink_screenshot") {
          const { data, size, serial } = result.json;
          return reply({
            content: [
              { type: "image", data, mimeType: "image/png" },
              { type: "text", text: `截图 ${size} 字节，设备 ${serial}` },
            ],
          });
        }
        return reply({
          content: [{ type: "text", text: JSON.stringify(result.json, null, 2) }],
        });
      } catch (err) {
        return reply({
          isError: true,
          content: [{ type: "text", text: JSON.stringify(errorBody(err), null, 2) }],
        });
      }
    }
    default:
      if (id === undefined || id === null) return null;
      return replyError(-32601, `方法不存在：${method}`);
  }
}

async function main() {
  // 客户端断开管道时安静退出，不抛 EPIPE 堆栈。
  process.stdout.on("error", () => process.exit(0));
  const service = createAgentService();
  const rl = readline.createInterface({ input: process.stdin });
  for await (const line of rl) {
    const text = line.trim();
    if (!text) continue;
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "JSON 解析失败" } })}\n`,
      );
      continue;
    }
    const response = await handleRpc(service, msg);
    if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
