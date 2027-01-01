#!/usr/bin/env node
/**
 * TwinLink Agent CLI：给 Agent（和人）直接操作手机的命令行。
 *
 * 用法：node agent/twinlink.mjs <子命令> [参数] [--json]
 * 无服务时自动拉起：先探 127.0.0.1:49323，没在跑就以分离进程启动
 * 同目录 server.mjs 并等它就绪，再走 HTTP API（token 从
 * ~/.twinlink/agent-token 读）。--direct 跳过 HTTP、进程内直连 adb。
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  AGENT_HOST,
  AGENT_PORT,
  createAgentService,
  defaultTokenFile,
  errorBody,
  loadOrCreateToken,
  resetToken,
} from "./core.mjs";

export const HELP = `TwinLink Agent CLI — 让 Agent 直接操作手机（本地协议，底层 adb）

用法：twinlink <子命令> [参数] [选项]

子命令：
  device-info                 设备信息（型号/屏幕/电量/连接状态，先跑这个）
  notifications               最近通知（伴侣配对同步的缓存）
  screenshot [--out 文件]     截图存 PNG（默认当前目录 twinlink-screenshot-<时间>.png）
  tap <x> <y>                 点击坐标（拟人化：±8px 偏移+随机停顿）
  swipe <x1> <y1> <x2> <y2> [--duration 毫秒]
                              滑动（拟人化曲线变速，默认 350ms）
  input <文本...>             输入文本（命中支付/删除/发布关键词需 --confirm）
  key <back|home|recents|power|volume-up|volume-down> [--long]
                              按键（power --long 长按需 --confirm）
  open <包名或应用名>         打开应用，如 open 微信 / open com.tencent.mm
  file-push <本地文件> <手机路径>
                              传文件到手机（覆盖已有文件需 --confirm）
  file-pull <手机路径> <本地路径>
                              从手机取文件（覆盖已有文件需 --confirm）
  serve [--port 端口]         前台启动协议服务（默认 127.0.0.1:49323）
  token [--reset]             查看 token（--reset 重新生成，旧的立即失效）

别名（与 skill 旧写法兼容，效果等价）：
  devices = device-info；open-app = open；push = file-push（只给本地文件时
  默认传到手机 /sdcard/Download/）；pull = file-pull（本地路径是目录时
  自动补手机文件名）

选项：
  --json            JSON 输出（screenshot 时图片以 base64 放在 data 字段）
  --confirm         确认危险操作（支付/删除/发布/覆盖/电源长按）
  --no-humanize     关闭拟人化（精确坐标/无停顿，仅调试用，默认开）
  --serial <序列号> 指定设备（多台时用）
  --port <端口>     协议服务端口（默认 49323）
  --direct          不走 HTTP 服务，进程内直连 adb
  --help            本帮助

无服务时自动拉起 server.mjs（分离进程，常驻 49323）。
退出码：0 成功，2 需要确认（加 --confirm 重跑），1 失败，64 用法错误。
`;

/** skill 旧写法别名 -> 正式子命令（新 Agent 照旧 skill 也能跑通）。 */
export const COMMAND_ALIASES = {
  devices: "device-info",
  "open-app": "open",
  push: "file-push",
  pull: "file-pull",
};

const COMMANDS = {
  "device-info": { method: "GET", path: "/agent/v1/device-info" },
  notifications: { method: "GET", path: "/agent/v1/notifications" },
  screenshot: { method: "POST", path: "/agent/v1/screenshot" },
  tap: { method: "POST", path: "/agent/v1/tap" },
  swipe: { method: "POST", path: "/agent/v1/swipe" },
  input: { method: "POST", path: "/agent/v1/input" },
  key: { method: "POST", path: "/agent/v1/key" },
  open: { method: "POST", path: "/agent/v1/open-app" },
  "file-push": { method: "POST", path: "/agent/v1/file-push" },
  "file-pull": { method: "POST", path: "/agent/v1/file-pull" },
};

/** 解析 argv -> {command, positional, flags}。未知选项抛错。 */
export function parseArgs(argv) {
  const flags = {
    json: false, confirm: false, humanize: true, direct: false,
    long: false, reset: false, help: false,
    serial: null, port: null, out: null, duration: null,
  };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case "--json": flags.json = true; break;
      case "--confirm": flags.confirm = true; break;
      case "--no-humanize": flags.humanize = false; break;
      case "--direct": flags.direct = true; break;
      case "--long": flags.long = true; break;
      case "--reset": flags.reset = true; break;
      case "--help": case "-h": flags.help = true; break;
      case "--serial": flags.serial = argv[++i] ?? null; break;
      case "--port": flags.port = Number(argv[++i]); break;
      case "--out": flags.out = argv[++i] ?? null; break;
      case "--duration": flags.duration = Number(argv[++i]); break;
      default:
        if (a.startsWith("--")) throw new Error(`未知选项：${a}（--help 看用法）`);
        positional.push(a);
    }
  }
  const [rawCommand, ...rest] = positional;
  const command = rawCommand ? (COMMAND_ALIASES[rawCommand] ?? rawCommand) : null;
  return { command, positional: rest, flags };
}

/** 子命令+位置参数 -> API 请求体。用法错误抛 Error。 */
export function buildRequest(rawCommand, positional, flags) {
  const command = COMMAND_ALIASES[rawCommand] ?? rawCommand;
  const spec = COMMANDS[command];
  if (!spec) throw new Error(`未知子命令：${rawCommand}（--help 看用法）`);
  const body = {};
  if (flags.serial) body.serial = flags.serial;
  if (flags.confirm) body.confirm = true;
  if (!flags.humanize) body.humanize = false;
  const need = (n, usage) => {
    if (positional.length < n) throw new Error(`用法：twinlink ${usage}`);
  };
  const int = (v, name) => {
    const n = Number(v);
    if (!Number.isInteger(n)) throw new Error(`${name} 必须是整数：${v}`);
    return n;
  };
  switch (command) {
    case "tap":
      need(2, "tap <x> <y>");
      body.x = int(positional[0], "x");
      body.y = int(positional[1], "y");
      break;
    case "swipe":
      need(4, "swipe <x1> <y1> <x2> <y2> [--duration 毫秒]");
      body.x1 = int(positional[0], "x1");
      body.y1 = int(positional[1], "y1");
      body.x2 = int(positional[2], "x2");
      body.y2 = int(positional[3], "y2");
      if (flags.duration !== null) body.durationMs = int(flags.duration, "duration");
      break;
    case "input":
      need(1, "input <文本...>");
      body.text = positional.join(" ");
      break;
    case "key":
      need(1, "key <back|home|recents|power|volume-up|volume-down>");
      body.key = positional[0];
      if (flags.long) body.longPress = true;
      break;
    case "open": {
      need(1, "open <包名或应用名>");
      const target = positional.join(" ");
      if (/^[a-zA-Z][\w]*(\.[\w]+)+$/.test(target)) body.package = target;
      else body.name = target;
      break;
    }
    case "file-push":
      need(1, "file-push <本地文件> [手机路径，默认 /sdcard/Download/<文件名>]");
      body.localPath = path.resolve(positional[0]);
      body.phonePath =
        positional[1] ?? `/sdcard/Download/${path.basename(positional[0])}`;
      break;
    case "file-pull": {
      need(2, "file-pull <手机路径> <本地路径或目录>");
      body.phonePath = positional[0];
      let local = path.resolve(positional[1]);
      try {
        if (fs.statSync(local).isDirectory()) {
          local = path.join(local, path.posix.basename(positional[0]));
        }
      } catch { /* 本地路径不存在时按文件路径用 */ }
      body.localPath = local;
      break;
    }
    default:
      break;
  }
  return { ...spec, body };
}

async function probe(port, token) {
  try {
    const res = await fetch(`http://${AGENT_HOST}:${port}/agent/v1/health`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(800),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** 服务没在跑就分离进程拉起 server.mjs，等就绪（最多约 5 秒）。 */
export async function ensureServer(port, token, env = process.env) {
  if (await probe(port, token)) return { started: false };
  const serverPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "server.mjs");
  const child = spawn(process.execPath, [serverPath, "--port", String(port)], {
    detached: true,
    stdio: "ignore",
    env,
    windowsHide: true,
  });
  child.unref();
  for (let i = 0; i < 50; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (await probe(port, token)) return { started: true, pid: child.pid };
  }
  throw new Error(`协议服务拉起失败（端口 ${port}）：手动跑 node agent/server.mjs 看报错`);
}

async function callApi(port, token, { method, path: apiPath, body }) {
  const res = await fetch(`http://${AGENT_HOST}:${port}${apiPath}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(method === "POST" ? { "content-type": "application/json" } : {}),
    },
    ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

function printHuman(command, data) {
  if (command === "device-info") {
    if (!data.connected) {
      console.log(`未连接。${data.note ?? ""}`);
      for (const d of data.devices ?? []) console.log(`  ${d.serial}  ${d.state}`);
      return;
    }
    const d = data.device ?? {};
    console.log(
      `已连接 ${d.model ?? ""}（${data.serial}）Android ${d.androidVersion ?? "?"}，` +
        `屏幕 ${d.screen ? `${d.screen.width}x${d.screen.height}` : "?"}，电量 ${d.batteryLevel ?? "?"}%`,
    );
    return;
  }
  if (command === "notifications") {
    const list = data.notifications ?? [];
    if (!list.length) console.log(data.note ?? "暂无通知。");
    for (const n of list) {
      console.log(`[${n.appName ?? n.app ?? "通知"}] ${n.title ?? ""} ${n.text ?? ""}`.trim());
    }
    return;
  }
  console.log(JSON.stringify(data, null, 2));
}

export async function runCli(argv, env = process.env) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    console.error(err.message);
    return 64;
  }
  const { command, positional, flags } = parsed;
  if (flags.help || !command) {
    console.log(HELP);
    return flags.help ? 0 : 64;
  }
  const port = flags.port ?? Number(env.TWINLINK_AGENT_PORT ?? AGENT_PORT);
  const tokenFile = defaultTokenFile(env);

  if (command === "token") {
    const token = flags.reset ? resetToken(tokenFile) : loadOrCreateToken(tokenFile);
    if (flags.json) console.log(JSON.stringify({ token, tokenFile, reset: flags.reset }));
    else {
      console.log(token);
      console.error(`（token 文件 ${tokenFile}，权限 600${flags.reset ? "，已重置，旧 token 失效" : ""}）`);
    }
    return 0;
  }
  if (command === "serve") {
    const { createAgentHttpServer } = await import("./server.mjs");
    const app = createAgentHttpServer({ env });
    await app.listen(port);
    console.log(`TwinLink Agent 协议服务已启动：http://${AGENT_HOST}:${port}/agent/v1`);
    console.log(`Token：${app.token()}（文件 ${app.tokenFile}）`);
    await new Promise(() => {}); // 前台常驻，Ctrl+C 退出
    return 0;
  }

  let request;
  try {
    request = buildRequest(command, positional, flags);
  } catch (err) {
    console.error(err.message);
    return 64;
  }

  let status;
  let data;
  try {
    if (flags.direct) {
      const service = createAgentService({ env });
      try {
        const result = await service.handle(request.method, request.path, request.body);
        status = result.status;
        data = result.json;
      } catch (err) {
        status = err.status ?? 500;
        data = errorBody(err);
      }
    } else {
      const token = env.TWINLINK_AGENT_TOKEN ?? loadOrCreateToken(tokenFile);
      await ensureServer(port, token, env);
      ({ status, data } = await callApi(port, token, request));
    }
  } catch (err) {
    console.error(`失败：${err.message}`);
    return 1;
  }

  if (status >= 400 || data?.error) {
    const message = data?.error?.message ?? `HTTP ${status}`;
    if (flags.json) console.log(JSON.stringify(data));
    else console.error(message);
    return data?.error?.code === "confirmation_required" ? 2 : 1;
  }

  if (command === "screenshot" && !flags.json) {
    const out =
      flags.out ??
      `twinlink-screenshot-${new Date().toISOString().replace(/[:.]/g, "-")}.png`;
    fs.writeFileSync(out, Buffer.from(data.data, "base64"));
    console.log(`截图已存：${path.resolve(out)}（${data.size} 字节，设备 ${data.serial}）`);
    return 0;
  }
  if (command === "screenshot" && flags.out) {
    fs.writeFileSync(flags.out, Buffer.from(data.data, "base64"));
  }
  if (flags.json) console.log(JSON.stringify(data));
  else printHuman(command, data);
  if (data?.warning) console.error(`注意：${data.warning}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runCli(process.argv.slice(2));
}
