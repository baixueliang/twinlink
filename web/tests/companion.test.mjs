/**
 * 伴侣通道后端单测：假手机 HTTP 服务 + 桌面 /v1 监听 + mDNS 包解析 + 多设备 scrcpy。
 * 不碰真手机、不发真组播（mDNS 只测包构造/解析/合并，浏览走注入 socket）。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createApp } from "../server/api.mjs";
import {
  connectRequest,
  createCompanionServer,
  createCompanionState,
  fetchSettingsFromPhone,
  isValidPairingToken,
  lanAddress,
  lanCandidates,
  normalizeSyncSettings,
  PAIRING_TOKEN_BYTES,
  pushClipboardToPhone,
  pushSettingsToPhone,
  ringPhone,
  sameDeviceIdentity,
} from "../server/companion.mjs";
import {
  browseTwinlink,
  buildMdnsQuery,
  mergeDiscovered,
  parseMdnsResponse,
  parsePingPhone,
  subnetProbeTargets,
} from "../server/mdns.mjs";
import { createScrcpyManager, serialFromArgs } from "../server/scrcpy.mjs";

/** 假手机：记录请求，按脚本回应 connect-request/settings/clipboard。 */
async function startFakePhone(t, { connectStatus = 200 } = {}) {
  const seen = [];
  let settings = normalizeSyncSettings(null);
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      const json = (status, data) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(data));
      };
      if (req.url === "/v1/connect-request") {
        if (connectStatus === 200) {
          json(200, { token: "phone-token", phoneName: "假手机", phonePort: 49322 });
        } else {
          json(connectStatus, { error: "no" });
        }
      } else if (req.url === "/v1/settings" && req.method === "POST") {
        settings = normalizeSyncSettings(JSON.parse(body || "{}"));
        json(200, settings);
      } else if (req.url === "/v1/settings") {
        json(200, settings);
      } else if (req.url === "/v1/clipboard") {
        json(200, { ok: true });
      } else if (req.url === "/v1/ring") {
        const ring = JSON.parse(body || "{}");
        json(200, { ok: true, ringing: ring.action !== "stop", seconds: ring.seconds ?? 30 });
      } else {
        json(404, { error: "nope" });
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return { port: server.address().port, seen, getSettings: () => settings };
}

test("connect-request：200 带 token，payload 含桌面名/地址/端口", async (t) => {
  const phone = await startFakePhone(t);
  const result = await connectRequest({
    host: "127.0.0.1",
    port: phone.port,
    desktopName: "测试电脑",
    desktopHost: "192.168.1.5",
    desktopPort: 49321,
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.token, "phone-token");
  const payload = JSON.parse(phone.seen[0].body);
  assert.deepEqual(payload, {
    desktopName: "测试电脑",
    desktopHost: "192.168.1.5",
    desktopPort: 49321,
  });
});

test("connect-request：403 拒绝原样返回；连不上记 0", async (t) => {
  const phone = await startFakePhone(t, { connectStatus: 403 });
  const rejected = await connectRequest({
    host: "127.0.0.1",
    port: phone.port,
    desktopName: "x",
    desktopHost: "",
    desktopPort: 49321,
  });
  assert.equal(rejected.status, 403);
  const unreachable = await connectRequest(
    { host: "127.0.0.1", port: 1, desktopName: "x", desktopHost: "", desktopPort: 49321 },
    { timeoutMs: 2000 },
  );
  assert.equal(unreachable.status, 0);
});

test("settings 推送/读取带 token 头，剪贴板推送", async (t) => {
  const phone = await startFakePhone(t);
  const target = { host: "127.0.0.1", port: phone.port, token: "phone-token" };
  const pushed = await pushSettingsToPhone({
    ...target,
    settings: { notificationMode: "code", clipboardPhoneToDesktop: false },
  });
  assert.equal(pushed.notificationMode, "code");
  assert.equal(pushed.clipboardPhoneToDesktop, false);
  assert.equal(pushed.clipboardDesktopToPhone, true);
  const fetched = await fetchSettingsFromPhone(target);
  assert.equal(fetched.notificationMode, "code");
  await pushClipboardToPhone({ ...target, text: "你好" });
  const clipboardReq = phone.seen.find((r) => r.url === "/v1/clipboard");
  assert.equal(clipboardReq.headers.authorization, "Bearer phone-token");
  assert.equal(JSON.parse(clipboardReq.body).text, "你好");
});

test("找手机响铃：POST /v1/ring 带 token 与 action/seconds", async (t) => {
  const phone = await startFakePhone(t);
  const target = { host: "127.0.0.1", port: phone.port, token: "phone-token" };
  const started = await ringPhone({ ...target, action: "start", seconds: 30 });
  assert.equal(started.ringing, true);
  const stopped = await ringPhone({ ...target, action: "stop" });
  assert.equal(stopped.ringing, false);
  const ringReqs = phone.seen.filter((r) => r.url === "/v1/ring");
  assert.equal(ringReqs.length, 2);
  assert.equal(ringReqs[0].headers.authorization, "Bearer " + target.token);
  assert.deepEqual(JSON.parse(ringReqs[0].body), { action: "start", seconds: 30 });
});

test("桌面 /v1/settings：无 token 401，带 token 可读写，手机改动进事件队列", async (t) => {
  const state = createCompanionState();
  const server = createCompanionServer(state, { logger: { log() {} } });
  const address = await server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  const base = `http://127.0.0.1:${address.port}`;

  assert.equal((await fetch(`${base}/v1/settings`)).status, 401);
  state.setTokens(["secret"]);
  const got = await fetch(`${base}/v1/settings`, {
    headers: { authorization: "Bearer secret" },
  });
  assert.equal(got.status, 200);
  assert.deepEqual(await got.json(), normalizeSyncSettings(null));

  const posted = await fetch(`${base}/v1/settings`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-twinlink-token": "secret" },
    body: JSON.stringify({ notificationSync: false, notificationMode: "important", importantApps: ["微信"] }),
  });
  assert.equal(posted.status, 200);
  const events = state.drainEvents();
  assert.equal(events.settings.notificationSync, false);
  assert.deepEqual(events.settings.importantApps, ["微信"]);
  assert.equal(state.drainEvents().settings, null);
});

test("桌面 /v1/notifications 与 /v1/clipboard 入队，队列有界", async (t) => {
  const state = createCompanionState();
  state.setTokens(["secret"]);
  const server = createCompanionServer(state, { logger: { log() {} } });
  const address = await server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  const base = `http://127.0.0.1:${address.port}`;
  const headers = { "content-type": "application/json", authorization: "Bearer secret" };
  await fetch(`${base}/v1/notifications`, {
    method: "POST",
    headers,
    body: JSON.stringify({ app: "短信", title: "验证码", text: "123456" }),
  });
  await fetch(`${base}/v1/clipboard`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "手机复制的" }),
  });
  const events = state.drainEvents();
  assert.equal(events.notifications[0].app, "短信");
  assert.deepEqual(events.clipboard, ["手机复制的"]);
});

test("API：discover/connect-request/tokens/events 走 /api/companion/*", async (t) => {
  const phone = await startFakePhone(t);
  const app = createApp({
    logger: { log() {} },
    browse: async () => ({
      phones: [{ name: "假手机", host: "127.0.0.1", port: phone.port }],
      note: "",
    }),
  });
  const address = await app.listen(0, "127.0.0.1");
  t.after(() => app.close());
  const base = `http://127.0.0.1:${address.port}`;
  const post = (route, body) =>
    fetch(`${base}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }).then((r) => r.json());

  const discovered = await (await fetch(`${base}/api/discover`)).json();
  assert.equal(discovered.phones[0].name, "假手机");
  const connected = await post("/api/companion/connect-request", {
    host: "127.0.0.1",
    port: phone.port,
    desktopName: "测试电脑",
  });
  assert.equal(connected.status, 200);
  assert.equal(connected.body.token, "phone-token");
  const registered = await post("/api/companion/tokens", { tokens: ["phone-token"] });
  assert.equal(registered.ok, true);
  assert.equal(registered.devices[0].token, "phone-token");
  const devicesBack = await (await fetch(`${base}/api/companion/devices`)).json();
  assert.equal(devicesBack.devices.length, 1);
  const pairingStatus = await (await fetch(`${base}/api/companion/pairing-code`)).json();
  assert.equal(pairingStatus.active, true);
  assert.match(pairingStatus.code, /^\d{6}$/);
  const events = await (await fetch(`${base}/api/companion/events`)).json();
  assert.deepEqual(events, { notifications: [], clipboard: [], settings: null, pairings: [] });
});

test("mDNS 查询包与响应解析（PTR/SRV/A + 压缩指针）", () => {
  const query = buildMdnsQuery();
  assert.equal(query.readUInt16BE(4), 1);
  const nameBytes = (name) => {
    const parts = [];
    for (const label of name.split(".")) {
      parts.push(Buffer.from([Buffer.byteLength(label)]), Buffer.from(label));
    }
    parts.push(Buffer.from([0]));
    return Buffer.concat(parts);
  };
  const service = "_twinlink._tcp.local";
  const header = Buffer.alloc(12);
  header.writeUInt16BE(3, 6);
  const instance = nameBytes(`Demo Phone.${service}`);
  const ptr = Buffer.concat([
    nameBytes(service),
    Buffer.from([0, 12, 0, 1, 0, 0, 0, 120, 0, instance.length]),
    instance,
  ]);
  const instanceOffset = 12 + nameBytes(service).length + 10;
  const target = nameBytes("demo-phone.local");
  const srvHead = Buffer.alloc(6);
  srvHead.writeUInt16BE(49322, 4);
  const srv = Buffer.concat([
    Buffer.from([0xc0 | (instanceOffset >> 8), instanceOffset & 0xff]),
    Buffer.from([0, 33, 0, 1, 0, 0, 0, 120, 0, 6 + target.length]),
    srvHead,
    target,
  ]);
  const targetOffset = 12 + ptr.length + 2 + 10 + 6;
  const a = Buffer.concat([
    Buffer.from([0xc0 | (targetOffset >> 8), targetOffset & 0xff]),
    Buffer.from([0, 1, 0, 1, 0, 0, 0, 120, 0, 4, 192, 168, 1, 10]),
  ]);
  const found = parseMdnsResponse(Buffer.concat([header, ptr, srv, a]));
  assert.equal(found.length, 1);
  assert.equal(found[0].name, "Demo Phone");
  assert.equal(found[0].host, "192.168.1.10");
  assert.equal(found[0].port, 49322);
  assert.deepEqual(parseMdnsResponse(Buffer.from([1, 2, 3])), []);
});

test("局域网候选：TUN/Tailscale 不算，WLAN 192.168 最优先", () => {
  const ifaces = {
    "vEthernet (Default Switch)": [{ family: "IPv4", internal: false, address: "172.21.224.1" }],
    Tailscale: [{ family: "IPv4", internal: false, address: "100.124.17.30" }],
    "ninja-tun": [{ family: "IPv4", internal: false, address: "198.18.0.1" }],
    WLAN: [{ family: "IPv4", internal: false, address: "192.168.1.122" }],
    Loopback: [{ family: "IPv4", internal: true, address: "127.0.0.1" }],
  };
  assert.deepEqual(lanCandidates(ifaces), ["192.168.1.122", "172.21.224.1"]);
  assert.equal(lanAddress(ifaces), "192.168.1.122");
  assert.equal(lanAddress({}), "");
});

test("mDNS 合并：后到包补齐 IP；浏览失败给手动 IP 提示", async () => {
  const merged = mergeDiscovered([
    [{ name: "Pixel", host: "", port: 49322, target: "pixel.local" }],
    [{ name: "Pixel", host: "192.168.1.20", port: 49322, target: "pixel.local" }],
  ]);
  assert.deepEqual(merged, [{ name: "Pixel", host: "192.168.1.20", port: 49322 }]);
  const failed = await browseTwinlink({
    timeoutMs: 50,
    probeImpl: async () => [],
    socketImpl: {
      createSocket() {
        throw new Error("no multicast");
      },
    },
  });
  assert.deepEqual(failed.phones, []);
  assert.match(failed.note, /手动输入/);
});

test("scrcpy 多设备：两台独立启停，serialFromArgs", async (t) => {
  assert.equal(serialFromArgs(["-s", "abc", "--max-size", "1440"]), "abc");
  assert.equal(serialFromArgs(["--max-size", "1440"]), null);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "twinlink-scrcpy-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fake = path.join(dir, "scrcpy");
  fs.writeFileSync(
    fake,
    "#!/usr/bin/env node\nprocess.on('SIGTERM', () => process.exit(0));\nsetInterval(() => {}, 1000);\n",
    { mode: 0o755 },
  );
  const manager = createScrcpyManager({ platform: "linux", stopTimeoutMs: 500 });
  t.after(() => manager.stop());
  await manager.start({ program: fake, args: ["-s", "phone-a"], adbPath: null, serial: "phone-a" });
  await manager.start({ program: fake, args: ["-s", "phone-b"], adbPath: null, serial: "phone-b" });
  assert.equal(manager.running("phone-a"), true);
  assert.equal(manager.running("phone-b"), true);
  assert.deepEqual(manager.runningSerials().sort(), ["phone-a", "phone-b"]);
  await manager.stop("phone-a");
  assert.equal(manager.running("phone-a"), false);
  assert.equal(manager.running("phone-b"), true);
  await manager.stop();
  assert.equal(manager.running(), false);
});

test("扫码配对 /v1/pair：成功发 token 且一次性，错码 401，满员 403", async (t) => {
  const state = createCompanionState();
  const server = createCompanionServer(state, { logger: { log() {} } });
  const address = await server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  const base = `http://127.0.0.1:${address.port}`;
  const pair = (code) =>
    fetch(`${base}/v1/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, phoneName: "假手机", phoneHost: "192.168.1.10", phonePort: 49322 }),
    });

  const issued = state.issuePairingCode("测试电脑");
  assert.match(issued.code, /^\d{6}$/);
  assert.equal(issued.port, 49321);
  assert.equal((await pair("000000" === issued.code ? "111111" : "000000")).status, 401);
  const ok = await pair(issued.code);
  assert.equal(ok.status, 200);
  const body = await ok.json();
  // token 定死 32 字节 64hex（安卓 isValidTokenFormat 只认这个格式）
  assert.equal(PAIRING_TOKEN_BYTES, 32);
  assert.match(body.token, /^[0-9a-f]{64}$/);
  assert.equal(isValidPairingToken(body.token), true);
  assert.equal(isValidPairingToken("a".repeat(48)), false);
  assert.equal(body.desktopName, "测试电脑");
  // 一次性：同码再用 401
  assert.equal((await pair(issued.code)).status, 401);
  const events = state.drainEvents();
  assert.equal(events.pairings.length, 1);
  assert.equal(events.pairings[0].phoneName, "假手机");
  // token 可用：拿它读 settings
  const settings = await fetch(`${base}/v1/settings`, {
    headers: { authorization: `Bearer ${body.token}` },
  });
  assert.equal(settings.status, 200);
  assert.equal((await settings.json()).verificationCodeAlways, true);
  // 满 4 台新机 403（权威登记四条无身份记录；同机重配不挡见下方用例）
  state.setTokens(["a", "b", "c", "d"], { authoritative: true });
  const issued2 = state.issuePairingCode("测试电脑");
  assert.equal((await pair(issued2.code)).status, 403);
});

test("扫码配对：失败 5 次作废，刷新后可用；非局域网 403", async () => {
  const state = createCompanionState();
  const issued = state.issuePairingCode("测试电脑");
  const wrong = issued.code === "000000" ? "111111" : "000000";
  for (let i = 0; i < 5; i++) {
    assert.equal(
      state.attemptPair({ code: wrong, phoneName: "x", phoneHost: "192.168.1.10", phonePort: 49322 }, "192.168.1.10").status,
      401,
    );
  }
  assert.equal(
    state.attemptPair({ code: issued.code, phoneName: "x", phoneHost: "192.168.1.10", phonePort: 49322 }, "192.168.1.10").status,
    401,
  );
  const issued2 = state.issuePairingCode("测试电脑");
  assert.equal(
    state.attemptPair({ code: issued2.code, phoneName: "x", phoneHost: "8.8.8.8", phonePort: 49322 }, "8.8.8.8").status,
    403,
  );
  assert.equal(
    state.attemptPair({ code: issued2.code, phoneName: "x", phoneHost: "192.168.1.10", phonePort: 49322 }, "192.168.1.10").status,
    200,
  );
});

test("子网探活兜底：目标覆盖 /24 除本机，ping 只认 TwinLink 手机", async () => {
  const targets = subnetProbeTargets(["192.168.1.122"]);
  assert.equal(targets.length, 253);
  assert.ok(targets.includes("192.168.1.115"));
  assert.ok(!targets.includes("192.168.1.122"));
  assert.equal(subnetProbeTargets(["192.168.1.122", "192.168.1.123", "10.0.0.2", "172.21.224.1"]).length, 506);
  assert.deepEqual(
    parsePingPhone("192.168.1.115", '{"app":"twinlink","v":1,"name":"V2506A","role":"phone"}'),
    { name: "V2506A", host: "192.168.1.115", port: 49322 },
  );
  assert.equal(parsePingPhone("192.168.5.9", '{"app":"other","role":"phone"}'), null);
  assert.equal(parsePingPhone("192.168.5.9", '{"app":"twinlink","role":"desktop"}'), null);
  assert.equal(parsePingPhone("192.168.5.9", "not json"), null);
  // mDNS 无应答时 browse 走探活并返回手机（vivo NSD 不应答的真机形态）。
  const found = await browseTwinlink({
    timeoutMs: 50,
    interfaces: { WLAN: [{ family: "IPv4", internal: false, address: "192.168.1.122" }] },
    probeImpl: async (ifaces) => {
      assert.deepEqual(ifaces, ["192.168.1.122"]);
      return [{ name: "V2506A", host: "192.168.1.115", port: 49322 }];
    },
    socketImpl: {
      createSocket() {
        throw new Error("no multicast");
      },
    },
  });
  assert.deepEqual(found.phones, [{ name: "V2506A", host: "192.168.1.115", port: 49322 }]);
  assert.equal(found.note, "");
});

test("配对记录落盘：重启恢复 token，坏文件改名留证不冒充空记录", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "twinlink-companion-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const storePath = path.join(dir, "companion-pairings.json");
  const deviceId = "123e4567-e89b-12d3-a456-426614174000";
  const first = createCompanionState({ storePath, logger: { log() {} } });
  const issued = first.issuePairingCode("测试电脑");
  const paired = first.attemptPair(
    { code: issued.code, phoneName: "假手机", phoneHost: "192.168.1.10", phonePort: 49322, deviceId },
    "192.168.1.10",
  );
  assert.equal(paired.status, 200);
  // 重启：新状态从落盘恢复，token 直接可用、身份在册
  const restarted = createCompanionState({ storePath, logger: { log() {} } });
  assert.equal(restarted.tokenAccepted(paired.body.token), true);
  assert.equal(restarted.listDevices()[0].deviceId, deviceId);
  // 前端启动登记空列表（合并语义）不清掉恢复的记录；权威同步才撤销
  restarted.setTokens([]);
  assert.equal(restarted.tokenAccepted(paired.body.token), true);
  restarted.setTokens([], { authoritative: true });
  assert.equal(restarted.tokenAccepted(paired.body.token), false);
  assert.equal(createCompanionState({ storePath, logger: { log() {} } }).listDevices().length, 0);
  // 坏文件：改名留证 + 按无记录启动
  fs.writeFileSync(storePath, "not json");
  const recovered = createCompanionState({ storePath, logger: { log() {} } });
  assert.equal(recovered.listDevices().length, 0);
  assert.ok(fs.readdirSync(dir).some((f) => f.includes(".corrupt-")));
});

test("满 4 台：同机重配不占名额换新 token，新机 403，IP 复用不误并", () => {
  const state = createCompanionState({ logger: { log() {} } });
  const ids = [1, 2, 3, 4].map((i) => `123e4567-e89b-12d3-a456-42661417400${i}`);
  state.setTokens(
    ids.map((deviceId, i) => ({
      token: String(i).repeat(64),
      deviceId,
      phoneName: `手机${i}`,
      phoneHost: `192.168.1.${10 + i}`,
      phonePort: 49322,
    })),
    { authoritative: true },
  );
  const pair = (deviceId, host) => {
    const issued = state.issuePairingCode("测试电脑");
    return state.attemptPair(
      { code: issued.code, phoneName: "手机", phoneHost: host, phonePort: 49322, deviceId },
      host,
    );
  };
  // 新机满员 403
  assert.equal(pair("123e4567-e89b-12d3-a456-426614174099", "192.168.1.99").status, 403);
  // 同 deviceId 换 IP 重配：成功、旧 token 失效、总数仍 4
  const again = pair(ids[0], "192.168.1.55");
  assert.equal(again.status, 200);
  assert.match(again.body.token, /^[0-9a-f]{64}$/);
  assert.equal(state.tokenAccepted("0".repeat(64)), false);
  assert.equal(state.tokenAccepted(again.body.token), true);
  assert.equal(state.listDevices().length, 4);
  // 别的 deviceId 占同 IP（IP 复用）不算同机，满员 403
  assert.equal(pair("123e4567-e89b-12d3-a456-426614174098", "192.168.1.55").status, 403);
  // 旧版无 deviceId 同 host 重配：host 兜底认同机
  assert.equal(pair("", "192.168.1.11").status, 200);
  assert.equal(state.listDevices().length, 4);
  assert.equal(
    sameDeviceIdentity({ deviceId: ids[1], phoneHost: "1.1.1.1" }, { deviceId: ids[2], phoneHost: "1.1.1.1" }),
    false,
  );
});

test("配对码状态回读：过期/已用自动换新，失败作废不自动换", () => {
  let t = 1_000_000;
  const state = createCompanionState({ now: () => t, logger: { log() {} } });
  // 无码回读自动发码
  const first = state.getPairingCodeStatus("测试电脑");
  assert.equal(first.active, true);
  assert.equal(first.refreshed, true);
  // 未过期回读同码不刷新
  const again = state.getPairingCodeStatus();
  assert.equal(again.code, first.code);
  assert.equal(again.refreshed, false);
  assert.ok(again.remainingMs > 0 && again.attemptsLeft === 5);
  // 过期回读自动换新码
  t += 5 * 60 * 1000 + 1;
  const renewed = state.getPairingCodeStatus();
  assert.equal(renewed.active, true);
  assert.equal(renewed.refreshed, true);
  // 失败 5 次作废：回读如实 voided 且不自动换码（防绕限爆破）
  const wrong = renewed.code === "000000" ? "111111" : "000000";
  for (let i = 0; i < 5; i++) {
    state.attemptPair({ code: wrong, phoneHost: "192.168.1.10" }, "192.168.1.10");
  }
  const voided = state.getPairingCodeStatus();
  assert.equal(voided.active, false);
  assert.equal(voided.reason, "voided");
  assert.equal(voided.attemptsLeft, 0);
  assert.equal(state.getPairingCodeStatus().code, voided.code);
  // 手动刷新后可用；用掉后回读自动换新
  const manual = state.issuePairingCode("测试电脑");
  const ok = state.attemptPair(
    { code: manual.code, phoneHost: "192.168.1.10", deviceId: "123e4567-e89b-12d3-a456-426614174000" },
    "192.168.1.10",
  );
  assert.equal(ok.status, 200);
  const afterUse = state.getPairingCodeStatus();
  assert.equal(afterUse.active, true);
  assert.equal(afterUse.refreshed, true);
});
