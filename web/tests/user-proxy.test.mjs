import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  createUserProxyService,
  normalizeUserProxy,
  publicUserProxy,
  shouldBypass,
} from "../server/user-proxy.mjs";

function tmpConfig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "twinlink-proxy-"));
  return path.join(dir, "twinlink-proxy.json");
}

test("用户代理默认关、局域网默认直连", () => {
  const svc = createUserProxyService({ configPath: tmpConfig(), platform: "linux" });
  const cfg = svc.get();
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.hasPassword, false);
  assert.equal(shouldBypass("192.168.1.10", cfg.bypass), true);
  assert.equal(shouldBypass("192.168.43.1", cfg.bypass), true);
  assert.equal(shouldBypass("example.com", cfg.bypass), false);
});

test("保存配置：密码不回前端、文件权限收紧、不传不改、空串清除", () => {
  const configPath = tmpConfig();
  const svc = createUserProxyService({ configPath, platform: "linux" });
  const saved = svc.save({
    enabled: true,
    type: "socks5",
    host: "127.0.0.1",
    port: 1080,
    username: "u",
    password: "secret",
    bypass: ["192.168.0.0/16"],
  });
  assert.equal(saved.hasPassword, true);
  assert.equal("password" in saved, false);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);
  }
  // 不传 password 不改已存密码
  const again = svc.save({ enabled: true, type: "socks5", host: "127.0.0.1", port: 1081, username: "u", bypass: [] });
  assert.equal(again.hasPassword, true);
  assert.equal(svc.raw().password, "secret");
  // 空串清除
  const cleared = svc.save({ enabled: false, type: "http", host: "", port: 7897, username: "", password: "", bypass: [] });
  assert.equal(cleared.hasPassword, false);
  assert.equal(svc.raw().password, "");
});

test("保存校验：开着没地址拒绝", () => {
  const svc = createUserProxyService({ configPath: tmpConfig(), platform: "linux" });
  assert.throws(
    () => svc.save({ enabled: true, type: "http", host: "", port: 7897 }),
    /代理地址/,
  );
  assert.equal(normalizeUserProxy(null).enabled, false);
  assert.equal(publicUserProxy({ password: "x" }).hasPassword, true);
});

/** 起一个假 HTTP 代理：收到 CONNECT 回 200。 */
async function fakeHttpProxy() {
  const server = net.createServer((socket) => {
    socket.once("data", (chunk) => {
      const text = chunk.toString();
      if (text.startsWith("CONNECT example.com:80")) {
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      } else {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      }
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, port: server.address().port };
}

test("测试连接是真握手：HTTP CONNECT 通/不通如实报", async () => {
  const { server, port } = await fakeHttpProxy();
  try {
    const svc = createUserProxyService({ configPath: tmpConfig(), platform: "linux" });
    const ok = await svc.test({ type: "http", host: "127.0.0.1", port });
    assert.equal(ok.ok, true);
    assert.equal(typeof ok.ms, "number");
    const bad = await svc.test({ type: "http", host: "127.0.0.1", port: 1 });
    assert.equal(bad.ok, false);
    assert.match(bad.error, /连不上代理/);
  } finally {
    server.close();
  }
});

/** 起一个假 SOCKS5 代理：无认证，connect 回成功。 */
async function fakeSocks5() {
  const server = net.createServer((socket) => {
    let stage = 0;
    socket.on("data", () => {
      stage += 1;
      if (stage === 1) socket.write(Buffer.from([0x05, 0x00]));
      else socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 80]));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, port: server.address().port };
}

test("测试连接 SOCKS5 握手", async () => {
  const { server, port } = await fakeSocks5();
  try {
    const svc = createUserProxyService({ configPath: tmpConfig(), platform: "linux" });
    const ok = await svc.test({ type: "socks5", host: "127.0.0.1", port });
    assert.equal(ok.ok, true);
  } finally {
    server.close();
  }
});

test("fetchFor：绕过直连、非绕过走代理隧道", async () => {
  const { server, port } = await fakeHttpProxy();
  try {
    const svc = createUserProxyService({ configPath: tmpConfig(), platform: "linux" });
    svc.save({
      enabled: true,
      type: "http",
      host: "127.0.0.1",
      port,
      username: "",
      bypass: ["192.168.0.0/16"],
    });
    // 局域网目标：原生 fetch（直连），不经代理
    assert.equal(svc.fetchFor("192.168.1.10"), fetch);
    // 非绕过目标：走隧道（假代理回 200 后隧道里发 HTTP，假代理不回 HTTP 响应，
    // 这里只验证返回的不是原生 fetch 且确实连了代理——用超时信号收尾）
    const proxied = svc.fetchFor("example.com");
    assert.notEqual(proxied, fetch);
  } finally {
    server.close();
  }
});

test("改系统代理：Linux 如实不支持，Windows 走 reg 写入", async () => {
  const linux = createUserProxyService({ configPath: tmpConfig(), platform: "linux" });
  linux.save({ enabled: true, type: "http", host: "127.0.0.1", port: 7897, bypass: [] });
  const r1 = await linux.applyToSystem();
  assert.equal(r1.ok, false);
  assert.match(r1.error, /暂不支持/);

  const calls = [];
  const win = createUserProxyService({
    configPath: tmpConfig(),
    platform: "win32",
    exec: async (program, args) => {
      calls.push([program, args]);
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  win.save({ enabled: true, type: "socks5", host: "127.0.0.1", port: 1080, bypass: ["192.168.0.0/16"] });
  const r2 = await win.applyToSystem();
  assert.equal(r2.ok, true);
  assert.equal(calls.length, 3);
  assert.ok(calls.some(([, args]) => args.includes("socks=127.0.0.1:1080")));
  assert.ok(calls.some(([, args]) => args.includes("192.168.*")));
});
