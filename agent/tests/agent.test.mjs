/**
 * TwinLink Agent 协议层单测：node --test agent/tests/agent.test.mjs
 * 全部用 mock adb（注入 runner / 临时假 adb 脚本），不碰真手机。
 */
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  AgentError,
  assessDanger,
  createAgentService,
  escapeInputText,
  jitterPoint,
  loadOrCreateToken,
  matchDangerKeywords,
  parseDevices,
  pauseMs,
  resetToken,
  swipeCurve,
  tokenMatches,
  validatePhonePath,
} from "../core.mjs";
import { createAgentHttpServer } from "../server.mjs";
import { handleRpc, TOOLS } from "../mcp.mjs";
import { buildRequest, parseArgs } from "../twinlink.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const PNG_1PX = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64",
);

/** 假 adb runner：记录调用，按命令返回固定输出。 */
function mockRunner({ motioneventOk = true, phoneFiles = new Set() } = {}) {
  const calls = [];
  const runner = async (args) => {
    calls.push(args);
    const joined = args.join(" ");
    const ok = (stdout = "") => ({
      code: 0,
      stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout),
      stderr: "",
    });
    if (args[0] === "devices") {
      return ok("List of devices attached\n192.168.1.10:37123 device model:V2506A\n");
    }
    if (joined.includes("exec-out screencap")) return ok(PNG_1PX);
    if (joined.includes("getprop ro.product.model")) return ok("V2506A\n");
    if (joined.includes("getprop ro.product.manufacturer")) return ok("vivo\n");
    if (joined.includes("getprop ro.build.version.release")) return ok("15\n");
    if (joined.includes("getprop ro.build.version.sdk")) return ok("35\n");
    if (joined.includes("wm size")) return ok("Physical size: 1260x2800\n");
    if (joined.includes("wm density")) return ok("Physical density: 480\n");
    if (joined.includes("dumpsys battery")) return ok("  level: 86\n  scale: 100\n");
    if (joined.includes("pm list packages")) {
      return ok("package:com.tencent.mm\npackage:com.example.demo\n");
    }
    if (joined.includes("motionevent")) {
      return motioneventOk ? ok() : { code: 1, stdout: Buffer.alloc(0), stderr: "unknown" };
    }
    if (args.includes("test")) {
      const target = args[args.length - 1].replace(/'/g, "");
      return phoneFiles.has(target)
        ? ok()
        : { code: 1, stdout: Buffer.alloc(0), stderr: "" };
    }
    if (args.includes("monkey") && joined.includes("missing")) {
      return ok("** No activities found to run, monkey aborted.\n");
    }
    return ok();
  };
  return { runner, calls };
}

function mockService(opts = {}) {
  const { runner, calls } = mockRunner(opts);
  const sleeps = [];
  const service = createAgentService({
    adbPath: "/mock/adb",
    runner,
    rng: opts.rng ?? (() => 0.5),
    sleep: async (ms) => sleeps.push(ms),
    notificationsProvider: opts.notificationsProvider ?? (() => ({ notifications: [], note: "无缓存" })),
  });
  return { service, calls, sleeps };
}

/* ---------------- 拟人化纯函数 ---------------- */

test("jitterPoint 偏移在 ±8px 内且不为负", () => {
  for (const rngValue of [0, 0.25, 0.5, 0.999]) {
    const p = jitterPoint(500, 500, () => rngValue);
    assert.ok(Math.abs(p.dx) <= 8 && Math.abs(p.dy) <= 8);
  }
  const corner = jitterPoint(2, 2, () => 0);
  assert.ok(corner.x >= 0 && corner.y >= 0);
});

test("pauseMs 在 300–1200ms", () => {
  assert.equal(pauseMs(() => 0), 300);
  assert.equal(pauseMs(() => 1), 1200);
  assert.ok(pauseMs(() => 0.5) >= 300 && pauseMs(() => 0.5) <= 1200);
});

test("swipeCurve 起终点准确、中间点偏离直线、t 单调", () => {
  const points = swipeCurve(100, 1000, 100, 200, () => 1, 10);
  assert.deepEqual(points[0], { x: 100, y: 1000, t: 0 });
  assert.deepEqual(points[points.length - 1], { x: 100, y: 200, t: 1 });
  assert.ok(points.some((p) => p.x !== 100), "曲线应偏离直线 x=100");
  for (let i = 1; i < points.length; i++) assert.ok(points[i].t > points[i - 1].t);
});

/* ---------------- 危险判定 ---------------- */

test("危险关键词：支付/删除/发布命中，英文词边界防误伤", () => {
  assert.ok(matchDangerKeywords("请支付100元").includes("支付"));
  assert.ok(matchDangerKeywords("删除这条").includes("删除"));
  assert.ok(matchDangerKeywords("发布到头条").includes("发布"));
  assert.ok(matchDangerKeywords("com.eg.android.AlipayGphone").includes("alipay"));
  assert.deepEqual(matchDangerKeywords("postman 打开看看"), []);
  assert.deepEqual(matchDangerKeywords("查一下电量"), []);
});

test("assessDanger：input/open-app/power长按", () => {
  assert.equal(assessDanger("input", { text: "转账给张三" }).dangerous, true);
  assert.equal(assessDanger("input", { text: "你好" }).dangerous, false);
  assert.equal(assessDanger("open-app", { name: "支付宝" }).dangerous, true);
  assert.equal(assessDanger("open-app", { name: "微信" }).dangerous, false);
  assert.equal(assessDanger("key", { key: "power", longPress: true }).dangerous, true);
  assert.equal(assessDanger("key", { key: "power" }).dangerous, false);
  assert.equal(assessDanger("key", { key: "back", longPress: true }).dangerous, false);
});

/* ---------------- token ---------------- */

test("token 生成持久化、权限600、重置失效、常量时间比较", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "twinlink-agent-"));
  const file = path.join(dir, "sub", "agent-token");
  const t1 = loadOrCreateToken(file);
  assert.match(t1, /^[0-9a-f]{64}$/);
  assert.equal(loadOrCreateToken(file), t1);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
  const t2 = resetToken(file);
  assert.notEqual(t2, t1);
  assert.equal(tokenMatches(t2, t2), true);
  assert.equal(tokenMatches(t1, t2), false);
  assert.equal(tokenMatches(null, t2), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

/* ---------------- 参数校验 ---------------- */

test("validatePhonePath 只允许 /sdcard 之下", () => {
  assert.equal(validatePhonePath("/sdcard/Download/a.txt"), "/sdcard/Download/a.txt");
  assert.throws(() => validatePhonePath("/data/local/tmp/a"), AgentError);
  assert.throws(() => validatePhonePath("/sdcard/../etc/passwd"), AgentError);
});

test("escapeInputText 空格与特殊字符", () => {
  assert.equal(escapeInputText("hello world"), "hello%sworld");
  assert.equal(escapeInputText("a&b;c"), "a\\&b\\;c");
});

test("parseDevices 解析状态与型号", () => {
  const devices = parseDevices(
    "List of devices attached\n192.168.1.10:37123 device model:V2506A\nABC unauthorized\n",
  );
  assert.deepEqual(devices, [
    { serial: "192.168.1.10:37123", state: "device", model: "V2506A" },
    { serial: "ABC", state: "unauthorized", model: null },
  ]);
});

/* ---------------- service 行为（mock adb） ---------------- */

test("device-info 返回型号/屏幕/电量", async () => {
  const { service } = mockService();
  const { json } = await service.handle("GET", "/agent/v1/device-info", {});
  assert.equal(json.connected, true);
  assert.equal(json.device.model, "V2506A");
  assert.deepEqual(json.device.screen, { width: 1260, height: 2800, density: 480 });
  assert.equal(json.device.batteryLevel, 86);
});

test("tap 拟人化偏移+停顿；humanize:false 精确无停顿", async () => {
  const { service, calls, sleeps } = mockService({ rng: () => 1 });
  const { json } = await service.handle("POST", "/agent/v1/tap", { x: 500, y: 600 });
  assert.equal(json.actual.x, 508);
  assert.ok(json.pausedMs >= 300 && json.pausedMs <= 1200);
  assert.ok(sleeps.length >= 1);
  assert.ok(calls.some((c) => c.join(" ").includes("input tap 508 608")));

  const exact = await service.handle("POST", "/agent/v1/tap", {
    x: 500, y: 600, humanize: false,
  });
  assert.deepEqual(exact.json.actual, { x: 500, y: 600 });
  assert.equal(exact.json.pausedMs, 0);
});

test("tap 参数校验：非整数 400", async () => {
  const { service } = mockService();
  await assert.rejects(
    service.handle("POST", "/agent/v1/tap", { x: 1.5, y: 2 }),
    (err) => err.status === 400,
  );
  await assert.rejects(
    service.handle("POST", "/agent/v1/tap", { y: 2 }),
    (err) => err.status === 400,
  );
});

test("swipe 曲线 motionevent 多段；不支持时回退单段", async () => {
  const a = mockService();
  const r1 = await a.service.handle("POST", "/agent/v1/swipe", {
    x1: 100, y1: 1000, x2: 100, y2: 200, durationMs: 400,
  });
  assert.equal(r1.json.method, "motionevent-curve");
  assert.ok(a.calls.filter((c) => c.includes("motionevent")).length >= 5);

  const b = mockService({ motioneventOk: false });
  const r2 = await b.service.handle("POST", "/agent/v1/swipe", {
    x1: 100, y1: 1000, x2: 100, y2: 200,
  });
  assert.equal(r2.json.method, "swipe-fallback");
  assert.ok(b.calls.some((c) => c.join(" ").includes("input swipe 100 1000 100 200")));
});

test("input 危险词 409，confirm:true 放行；中文带 warning", async () => {
  const { service } = mockService();
  await assert.rejects(
    service.handle("POST", "/agent/v1/input", { text: "删除全部" }),
    (err) => err.status === 409 && err.code === "confirmation_required",
  );
  const ok = await service.handle("POST", "/agent/v1/input", {
    text: "删除全部", confirm: true,
  });
  assert.equal(ok.json.ok, true);
  assert.ok(ok.json.warning.includes("非 ASCII"));
});

test("key 白名单与 power 长按确认", async () => {
  const { service, calls } = mockService();
  await assert.rejects(
    service.handle("POST", "/agent/v1/key", { key: "menu" }),
    (err) => err.status === 400,
  );
  await assert.rejects(
    service.handle("POST", "/agent/v1/key", { key: "power", longPress: true }),
    (err) => err.status === 409,
  );
  const back = await service.handle("POST", "/agent/v1/key", { key: "back" });
  assert.equal(back.json.code, 4);
  assert.ok(calls.some((c) => c.join(" ").endsWith("input keyevent 4")));
});

test("screenshot base64 与 PNG 二进制两种形态", async () => {
  const { service } = mockService();
  const json = await service.handle("POST", "/agent/v1/screenshot", {});
  assert.equal(json.json.encoding, "base64");
  assert.ok(Buffer.from(json.json.data, "base64").equals(PNG_1PX));
  const bin = await service.handle("POST", "/agent/v1/screenshot", { format: "png" });
  assert.equal(bin.contentType, "image/png");
  assert.ok(bin.binary.equals(PNG_1PX));
});

test("open-app 名称映射/包名/危险确认/未安装", async () => {
  const { service, calls } = mockService();
  const wx = await service.handle("POST", "/agent/v1/open-app", { name: "微信" });
  assert.equal(wx.json.package, "com.tencent.mm");
  assert.ok(calls.some((c) => c.join(" ").includes("monkey -p com.tencent.mm")));
  await assert.rejects(
    service.handle("POST", "/agent/v1/open-app", { name: "支付宝" }),
    (err) => err.status === 409,
  );
  await assert.rejects(
    service.handle("POST", "/agent/v1/open-app", { package: "com.missing.app" }),
    (err) => err.status === 404,
  );
});

test("file-push 覆盖需确认；file-pull 不存在 404", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "twinlink-agent-"));
  const local = path.join(dir, "a.txt");
  fs.writeFileSync(local, "hi");
  const { service } = mockService({
    phoneFiles: new Set(["/sdcard/Download/a.txt"]),
  });
  await assert.rejects(
    service.handle("POST", "/agent/v1/file-push", {
      localPath: local, phonePath: "/sdcard/Download/a.txt",
    }),
    (err) => err.status === 409,
  );
  const pushed = await service.handle("POST", "/agent/v1/file-push", {
    localPath: local, phonePath: "/sdcard/Download/a.txt", confirm: true,
  });
  assert.equal(pushed.json.overwrote, true);
  await assert.rejects(
    service.handle("POST", "/agent/v1/file-pull", {
      phonePath: "/sdcard/Download/nope.txt", localPath: path.join(dir, "b.txt"),
    }),
    (err) => err.status === 404,
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test("notifications 空+说明不编造", async () => {
  const { service } = mockService();
  const { json } = await service.handle("GET", "/agent/v1/notifications", {});
  assert.deepEqual(json.notifications, []);
  assert.ok(json.note);
});

test("未知路由 404 / 方法不对 405", async () => {
  const { service } = mockService();
  await assert.rejects(service.handle("GET", "/agent/v1/nope", {}), (e) => e.status === 404);
  await assert.rejects(service.handle("GET", "/agent/v1/tap", {}), (e) => e.status === 405);
});

/* ---------------- HTTP 鉴权 ---------------- */

test("HTTP Bearer 鉴权：无 token 401，带 token 200，截图 PNG", async () => {
  const { service } = mockService();
  const app = createAgentHttpServer({ service, token: "test-token", logger: { log() {} } });
  const addr = await app.listen(0);
  const base = `http://127.0.0.1:${addr.port}/agent/v1`;
  try {
    const noAuth = await fetch(`${base}/device-info`);
    assert.equal(noAuth.status, 401);
    const wrong = await fetch(`${base}/device-info`, {
      headers: { authorization: "Bearer wrong" },
    });
    assert.equal(wrong.status, 401);
    const okRes = await fetch(`${base}/device-info`, {
      headers: { authorization: "Bearer test-token" },
    });
    assert.equal(okRes.status, 200);
    assert.equal((await okRes.json()).connected, true);
    const shot = await fetch(`${base}/screenshot`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-token",
        "content-type": "application/json",
        accept: "image/png",
      },
      body: "{}",
    });
    assert.equal(shot.headers.get("content-type"), "image/png");
    assert.ok(Buffer.from(await shot.arrayBuffer()).equals(PNG_1PX));
    const danger = await fetch(`${base}/input`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ text: "支付" }),
    });
    assert.equal(danger.status, 409);
    assert.equal((await danger.json()).error.code, "confirmation_required");
  } finally {
    await app.close();
  }
});

/* ---------------- MCP 冒烟 ---------------- */

test("MCP initialize/tools/list/tools/call（mock adb）", async () => {
  const { service } = mockService();
  const init = await handleRpc(service, {
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2024-11-05" },
  });
  assert.equal(init.result.serverInfo.name, "twinlink");
  const list = await handleRpc(service, { jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.equal(list.result.tools.length, TOOLS.length);
  assert.ok(list.result.tools.some((t) => t.name === "twinlink_tap"));
  const call = await handleRpc(service, {
    jsonrpc: "2.0", id: 3, method: "tools/call",
    params: { name: "twinlink_device_info", arguments: {} },
  });
  assert.ok(call.result.content[0].text.includes("V2506A"));
  const shot = await handleRpc(service, {
    jsonrpc: "2.0", id: 4, method: "tools/call",
    params: { name: "twinlink_screenshot", arguments: {} },
  });
  assert.equal(shot.result.content[0].type, "image");
  assert.equal(shot.result.content[0].mimeType, "image/png");
  const danger = await handleRpc(service, {
    jsonrpc: "2.0", id: 5, method: "tools/call",
    params: { name: "twinlink_input", arguments: { text: "删除" } },
  });
  assert.equal(danger.result.isError, true);
  assert.ok(danger.result.content[0].text.includes("confirmation_required"));
  const unknown = await handleRpc(service, { jsonrpc: "2.0", id: 6, method: "nope" });
  assert.equal(unknown.error.code, -32601);
});

/* ---------------- CLI ---------------- */

test("CLI parseArgs/buildRequest", () => {
  const { command, positional, flags } = parseArgs([
    "tap", "100", "200", "--json", "--no-humanize",
  ]);
  assert.equal(command, "tap");
  assert.deepEqual(positional, ["100", "200"]);
  assert.equal(flags.json, true);
  assert.equal(flags.humanize, false);
  const req = buildRequest("tap", positional, flags);
  assert.deepEqual(req.body, { humanize: false, x: 100, y: 200 });
  const open = buildRequest("open", ["微信"], parseArgs(["open", "微信"]).flags);
  assert.equal(open.body.name, "微信");
  const openPkg = buildRequest(
    "open", ["com.tencent.mm"], parseArgs(["open", "com.tencent.mm"]).flags,
  );
  assert.equal(openPkg.body.package, "com.tencent.mm");
  assert.throws(() => parseArgs(["tap", "--bogus"]));
  assert.throws(() => buildRequest("tap", ["1"], flags));
  // skill 旧写法别名：devices/open-app/push/pull 必须能跑通
  assert.equal(parseArgs(["devices", "--json"]).command, "device-info");
  assert.equal(parseArgs(["open-app", "微信"]).command, "open");
  const push = buildRequest("push", ["/tmp/a.txt"], parseArgs(["push", "/tmp/a.txt"]).flags);
  assert.equal(push.path, "/agent/v1/file-push");
  assert.equal(push.body.phonePath, "/sdcard/Download/a.txt");
  const pull = buildRequest(
    "pull", ["/sdcard/Download/b.txt", "/tmp"],
    parseArgs(["pull", "/sdcard/Download/b.txt", "/tmp"]).flags,
  );
  assert.equal(pull.path, "/agent/v1/file-pull");
  assert.equal(pull.body.localPath, "/tmp/b.txt");
});

function runProcess(args, env) {
  return new Promise((resolve) => {
    execFile(process.execPath, args, { env, timeout: 20_000 }, (err, stdout, stderr) => {
      resolve({ code: err?.code ?? 0, stdout, stderr });
    });
  });
}

test("CLI --help 中文 + --direct --json device-info（假 adb）", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "twinlink-agent-"));
  const adbPath = path.join(dir, "adb");
  fs.writeFileSync(
    adbPath,
    `#!/usr/bin/env node
const a = process.argv.slice(2).join(" ");
if (a.startsWith("devices")) console.log("192.168.1.10:37123 device model:V2506A");
else if (a.includes("getprop ro.product.model")) console.log("V2506A");
else if (a.includes("wm size")) console.log("Physical size: 1260x2800");
else if (a.includes("wm density")) console.log("Physical density: 480");
else if (a.includes("dumpsys battery")) console.log("level: 86");
else if (a.includes("getprop")) console.log("15");
`,
    { mode: 0o755 },
  );
  const env = {
    ...process.env,
    TWINLINK_ADB: adbPath,
    TWINLINK_AGENT_TOKEN_FILE: path.join(dir, "agent-token"),
  };
  const cli = path.join(here, "..", "twinlink.mjs");
  const help = await runProcess([cli, "--help"], env);
  assert.equal(help.code, 0);
  assert.ok(help.stdout.includes("device-info"));
  assert.ok(help.stdout.includes("拟人化"));
  const info = await runProcess([cli, "device-info", "--direct", "--json"], env);
  assert.equal(info.code, 0, info.stderr);
  assert.equal(JSON.parse(info.stdout).connected, true);
  const token = await runProcess([cli, "token", "--json"], env);
  assert.match(JSON.parse(token.stdout).token, /^[0-9a-f]{64}$/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("CLI 无服务自动拉起 server 并走 HTTP", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "twinlink-agent-"));
  const adbPath = path.join(dir, "adb");
  fs.writeFileSync(
    adbPath,
    `#!/usr/bin/env node
const a = process.argv.slice(2).join(" ");
if (a.startsWith("devices")) console.log("192.168.1.10:37123 device model:V2506A");
else if (a.includes("getprop ro.product.model")) console.log("V2506A");
else if (a.includes("wm size")) console.log("Physical size: 1260x2800");
else if (a.includes("wm density")) console.log("Physical density: 480");
else if (a.includes("dumpsys battery")) console.log("level: 86");
else if (a.includes("getprop")) console.log("15");
`,
    { mode: 0o755 },
  );
  const port = 49400 + Math.floor(Math.random() * 400);
  const env = {
    ...process.env,
    TWINLINK_ADB: adbPath,
    TWINLINK_AGENT_TOKEN_FILE: path.join(dir, "agent-token"),
  };
  const cli = path.join(here, "..", "twinlink.mjs");
  try {
    const info = await runProcess(
      [cli, "device-info", "--json", "--port", String(port)],
      env,
    );
    assert.equal(info.code, 0, info.stderr);
    assert.equal(JSON.parse(info.stdout).connected, true);
  } finally {
    // 清掉自动拉起的分离进程
    spawn("pkill", ["-f", `server.mjs --port ${port}`]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
