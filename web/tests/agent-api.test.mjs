/**
 * Agent 协议网页后端集成测试：node --test tests/agent-api.test.mjs
 * /agent/v1/* 同等路由（Bearer agent token）+ /api/agent/* 管理端点，
 * 用假 adb，不碰真手机。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createApp } from "../server/api.mjs";
import { createCompanionState } from "../server/companion.mjs";

const FAKE_ADB = `
const a = process.argv.slice(2).join(" ");
if (a.startsWith("devices")) console.log("192.168.1.10:37123 device model:V2506A");
else if (a.includes("getprop ro.product.model")) console.log("V2506A");
else if (a.includes("wm size")) console.log("Physical size: 1260x2800");
else if (a.includes("wm density")) console.log("Physical density: 480");
else if (a.includes("dumpsys battery")) console.log("level: 86");
else if (a.includes("getprop")) console.log("15");
`;

async function makeApp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "twinlink-web-agent-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const adbPath = path.join(dir, "adb");
  fs.writeFileSync(adbPath, `#!/usr/bin/env node\n${FAKE_ADB}\n`, { mode: 0o755 });
  const dirs = {
    desktop: path.join(dir, "Desktop"),
    downloads: path.join(dir, "Downloads"),
    cache: path.join(dir, "cache"),
  };
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
  const companion = createCompanionState();
  const app = createApp({
    dirs,
    companion,
    env: {
      ...process.env,
      TWINLINK_ADB: adbPath,
      TWINLINK_AGENT_TOKEN_FILE: path.join(dir, "agent-token"),
      TWINLINK_AGENT_PORT: String(49500 + Math.floor(Math.random() * 300)),
    },
    logger: { log() {} },
  });
  const addr = await app.listen(0, "127.0.0.1");
  t.after(() => app.close());
  return { app, companion, base: `http://127.0.0.1:${addr.port}` };
}

test("/agent/v1 路由：Bearer 鉴权 + device-info + 危险 409", async (t) => {
  const { base, app } = await makeApp(t);
  const info = await (await fetch(`${base}/api/agent/info`)).json();
  assert.match(info.address, /127\.0\.0\.1:\d+\/agent\/v1/);
  assert.match(info.token, /^[0-9a-f]{64}$/);
  assert.equal(info.standaloneRunning, false);

  const noAuth = await fetch(`${base}/agent/v1/device-info`);
  assert.equal(noAuth.status, 401);

  const ok = await fetch(`${base}/agent/v1/device-info`, {
    headers: { authorization: `Bearer ${info.token}` },
  });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).device.model, "V2506A");

  const danger = await fetch(`${base}/agent/v1/input`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${info.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ text: "删除" }),
  });
  assert.equal(danger.status, 409);
  assert.ok(app.agentApi);
});

test("notifications 读伴侣历史（drain 不清）", async (t) => {
  const { base, companion } = await makeApp(t);
  companion.pushNotification({ appName: "微信", title: "张三", text: "在吗" });
  companion.drainEvents();
  const info = await (await fetch(`${base}/api/agent/info`)).json();
  const res = await fetch(`${base}/agent/v1/notifications`, {
    headers: { authorization: `Bearer ${info.token}` },
  });
  const data = await res.json();
  assert.equal(data.notifications.length, 1);
  assert.equal(data.notifications[0].title, "张三");
});

test("reset-token 后旧 token 失效、新 token 可用", async (t) => {
  const { base } = await makeApp(t);
  const before = await (await fetch(`${base}/api/agent/info`)).json();
  const reset = await (
    await fetch(`${base}/api/agent/reset-token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    })
  ).json();
  assert.equal(reset.ok, true);
  assert.notEqual(reset.token, before.token);
  const oldRes = await fetch(`${base}/agent/v1/health`, {
    headers: { authorization: `Bearer ${before.token}` },
  });
  assert.equal(oldRes.status, 401);
  const newRes = await fetch(`${base}/agent/v1/health`, {
    headers: { authorization: `Bearer ${reset.token}` },
  });
  assert.equal(newRes.status, 200);
});

test("start/stop 独立服务（49323 同等逻辑，测试用随机端口）", async (t) => {
  const { base } = await makeApp(t);
  const started = await (
    await fetch(`${base}/api/agent/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    })
  ).json();
  assert.equal(started.ok, true);
  assert.equal(started.running, true);
  const info = await (await fetch(`${base}/api/agent/info`)).json();
  assert.equal(info.standaloneRunning, true);
  // 独立服务同样认 token
  const health = await fetch(`${info.address}/health`, {
    headers: { authorization: `Bearer ${info.token}` },
  });
  assert.equal(health.status, 200);
  const stopped = await (
    await fetch(`${base}/api/agent/stop`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    })
  ).json();
  assert.equal(stopped.ok, true);
  assert.equal(stopped.running, false);
});
