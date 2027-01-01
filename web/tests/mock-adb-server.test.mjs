/**
 * 网页版后端 + 假 adb/scrcpy 集成测试：
 *   node --test tests/mock-adb-server.test.mjs（在 web/ 目录）
 *
 * 与 server.test.mjs 的区别：这里用仓库根 tests/mock-adb 的可配置假工具，
 * 同一个服务进程内改配置文件切换场景（在线→掉线→重连、超时、乱码、
 * 传输中断、scrcpy 立即退出等），断言不崩溃、错误中文可读、
 * 异常后再次请求恢复正常，并用假工具的调用记录断言命令拼接。
 * POSIX only：Windows 上无扩展名脚本不能被 spawn（见 tests/mock-adb/README.md）。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { installMockTools } from "../../tests/mock-adb/install.mjs";
import { createApp } from "../server/api.mjs";
import { createScrcpyManager } from "../server/scrcpy.mjs";

const SERIAL = "192.168.1.10:37123";
const CHINESE = /[\u4e00-\u9fff]/;

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "twinlink-web-mock-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeDirs(root) {
  const dirs = {
    desktop: path.join(root, "Desktop"),
    downloads: path.join(root, "Downloads"),
    cache: path.join(root, "cache"),
  };
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });
  return dirs;
}

/** 起一个指向假工具的服务；返回 { base, mock, dirs, run, post }。 */
async function startMockApp(t, config = { scenario: "online" }) {
  const root = makeTempDir(t);
  const dirs = makeDirs(root);
  const mock = installMockTools(root, { config });
  const app = createApp({
    dirs,
    env: mock.env(),
    platform: "linux",
    logger: { log() {} },
  });
  const address = await app.listen(0, "127.0.0.1");
  t.after(() => app.close());
  const base = `http://127.0.0.1:${address.port}`;
  const post = async (route, body) => {
    const res = await fetch(`${base}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  const run = (args, timeoutMs = 10_000, program = mock.adb) =>
    post("/api/run", { program, args, timeoutMs });
  return { base, mock, dirs, root, run, post };
}

function skipOnWindows(t) {
  if (process.platform === "win32") {
    t.skip("Windows 上假工具无 .exe 不能被后端 spawn，见 tests/mock-adb/README.md");
    return true;
  }
  return false;
}

async function waitFor(predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("waitFor 超时");
}

test("tool-status 解析到假工具，online 全链路（devices/mdns/shell）", async (t) => {
  if (skipOnWindows(t)) return;
  const { base, mock, run } = await startMockApp(t);

  const status = await (await fetch(`${base}/api/tool-status?adb=&scrcpy=`)).json();
  assert.equal(status.adb, mock.adb);
  assert.equal(status.adbSource, "configured");
  assert.equal(status.scrcpy, mock.scrcpy);
  assert.equal(status.scrcpySource, "configured");

  const devices = await run(["devices", "-l"]);
  assert.equal(devices.status, 200);
  assert.equal(devices.body.code, 0);
  assert.match(devices.body.stdout, /192\.168\.1\.10:37123\tdevice .*model:Demo_Phone/);

  const mdns = await run(["mdns", "services"]);
  assert.match(mdns.body.stdout, /_adb-tls-connect\._tcp/);

  const battery = await run(["-s", SERIAL, "shell", "dumpsys", "battery"]);
  assert.match(battery.body.stdout, /level: 86/);

  // 调用记录断言命令拼接原样到达假 adb。
  const argvList = mock.readLog().map((entry) => entry.argv);
  assert.deepEqual(argvList, [
    ["devices", "-l"],
    ["mdns", "services"],
    ["-s", SERIAL, "shell", "dumpsys", "battery"],
  ]);
});

test("掉线→unauthorized→offline→恢复在线：同一服务不重启", async (t) => {
  if (skipOnWindows(t)) return;
  const { mock, run } = await startMockApp(t);

  assert.match((await run(["devices", "-l"])).body.stdout, /\tdevice/);

  mock.setConfig({ scenario: "dropped" });
  const dropped = await run(["devices", "-l"]);
  assert.equal(dropped.status, 200);
  assert.equal(dropped.body.stdout.trim(), "List of devices attached");

  mock.setConfig({ scenario: "unauthorized" });
  assert.match((await run(["devices", "-l"])).body.stdout, /unauthorized/);
  const unauthShell = await run(["-s", "XYZ987", "shell", "dumpsys", "battery"]);
  assert.equal(unauthShell.status, 200); // adb 非零退出码透传，不当服务错误
  assert.equal(unauthShell.body.code, 1);
  assert.match(unauthShell.body.stderr, /device unauthorized/);

  mock.setConfig({ scenario: "offline" });
  assert.match((await run(["devices", "-l"])).body.stdout, /offline/);

  // 状态回到可重连：切回在线后再次请求正常。
  mock.setConfig({ scenario: "online" });
  const recovered = await run(["devices", "-l"]);
  assert.equal(recovered.body.code, 0);
  assert.match(recovered.body.stdout, /Demo_Phone/);
});

test("多设备与 flaky 序列（在线→空→unauthorized→在线）", async (t) => {
  if (skipOnWindows(t)) return;
  const { mock, run } = await startMockApp(t, { scenario: "multi" });
  const multi = await run(["devices", "-l"]);
  const lines = multi.body.stdout.trim().split("\n").slice(1);
  assert.equal(lines.length, 4);

  mock.clearState();
  mock.setConfig({ scenario: "flaky" });
  assert.match((await run(["devices"])).body.stdout, /\tdevice/);
  assert.equal((await run(["devices"])).body.stdout.trim(), "List of devices attached");
  assert.match((await run(["devices"])).body.stdout, /unauthorized/);
  assert.match((await run(["devices"])).body.stdout, /\tdevice/);
});

test("命令超时：504 中文提示，之后请求恢复；忽略 SIGTERM 也被强杀", async (t) => {
  if (skipOnWindows(t)) return;
  const { mock, run } = await startMockApp(t, { scenario: "timeout", delayMs: 5_000 });

  const started = Date.now();
  const timedOut = await run(["devices", "-l"], 1_000);
  assert.equal(timedOut.status, 504);
  assert.match(timedOut.body.error, /超时/);
  assert.match(timedOut.body.error, CHINESE);
  assert.ok(Date.now() - started < 4_000, "超时应 kill 子进程而不是等它跑完");

  mock.setConfig({ scenario: "online" });
  assert.equal((await run(["devices", "-l"])).body.code, 0);

  // 子进程忽略 SIGTERM 时，runner 的 SIGKILL 兜底要能收尾。
  mock.setConfig({ scenario: "scrcpy-ignore-sigterm" });
  const stubborn = await run(["-s", SERIAL], 1_000, mock.scrcpy);
  assert.equal(stubborn.status, 504);
  assert.match(stubborn.body.error, /超时/);
  mock.setConfig({ scenario: "online" });
  assert.equal((await run(["devices", "-l"])).body.code, 0);
});

test("乱码/异常输出：200 且 JSON 可解析，服务不崩、后续正常", async (t) => {
  if (skipOnWindows(t)) return;
  const { mock, run } = await startMockApp(t, { scenario: "garbled" });

  const devices = await run(["devices", "-l"]);
  assert.equal(devices.status, 200);
  assert.equal(typeof devices.body.stdout, "string");
  assert.ok(devices.body.stdout.includes("\uFFFD"), "非法字节应变成替换字符");

  const shell = await run(["-s", SERIAL, "shell", "dumpsys", "battery"]);
  assert.equal(shell.status, 200);
  assert.ok(shell.body.stdout.includes("\uFFFD"));

  mock.setConfig({ scenario: "daemon-fail" });
  const daemon = await run(["devices", "-l"]);
  assert.equal(daemon.status, 200);
  assert.equal(daemon.body.code, 1);
  assert.match(daemon.body.stderr, /cannot connect to daemon/);

  mock.setConfig({ scenario: "online" });
  assert.match((await run(["devices", "-l"])).body.stdout, /Demo_Phone/);
});

test("pair 成功/失败、connect 失败文案、IP 变化后重连新地址", async (t) => {
  if (skipOnWindows(t)) return;
  const { mock, run } = await startMockApp(t);

  const paired = await run(["pair", "192.168.1.10:37123", "123456"]);
  assert.match(paired.body.stdout, /Successfully paired/);

  mock.setConfig({ scenario: "pair-fail" });
  const pairFailed = await run(["pair", "192.168.1.10:37123", "123456"]);
  assert.equal(pairFailed.body.code, 1);
  assert.match(pairFailed.body.stdout, /Failed:/);

  mock.clearState();
  mock.setConfig({ scenario: "ip-changed" });
  const mdnsOld = await run(["mdns", "services"]);
  assert.match(mdnsOld.body.stdout, /192\.168\.1\.10:40001/);
  const refused = await run(["connect", "192.168.1.10:40001"]);
  assert.equal(refused.body.code, 0); // 真 adb connect 失败退出码也是 0
  assert.match(refused.body.stdout, /failed to connect/);

  const mdnsNew = await run(["mdns", "services"]);
  assert.match(mdnsNew.body.stdout, /192\.168\.1\.99:40001/);
  const connected = await run(["connect", "192.168.1.99:40001"]);
  assert.match(connected.body.stdout, /connected to 192\.168\.1\.99:40001/);
  assert.match((await run(["devices", "-l"])).body.stdout, /192\.168\.1\.99:40001\tdevice/);
});

test("push/pull 成功与中断、install 失败，中断后重试恢复", async (t) => {
  if (skipOnWindows(t)) return;
  const { mock, dirs, run } = await startMockApp(t);
  const local = path.join(dirs.downloads, "报告 final.pdf");
  fs.writeFileSync(local, "hello");

  const pushed = await run(["-s", SERIAL, "push", local, "/sdcard/Download/"]);
  assert.equal(pushed.body.code, 0);
  assert.match(pushed.body.stdout, /1 file pushed/);

  mock.setConfig({ scenario: "push-interrupt" });
  const pushBroken = await run(["-s", SERIAL, "push", local, "/sdcard/Download/"]);
  assert.equal(pushBroken.status, 200);
  assert.equal(pushBroken.body.code, 1);
  assert.match(pushBroken.body.stderr, /Broken pipe/);

  mock.setConfig({ scenario: "online" });
  assert.equal((await run(["-s", SERIAL, "push", local, "/sdcard/Download/"])).body.code, 0);

  const pulled = await run([
    "-s", SERIAL, "pull", "/sdcard/Download/报告 final.pdf", `${dirs.downloads}/`,
  ]);
  assert.equal(pulled.body.code, 0);
  assert.match(fs.readFileSync(local, "utf8"), /mock-pull:/);

  mock.setConfig({ scenario: "pull-interrupt" });
  const pullBroken = await run([
    "-s", SERIAL, "pull", "/sdcard/Download/big.bin", `${dirs.downloads}/`,
  ]);
  assert.equal(pullBroken.body.code, 1);
  assert.equal(fs.readFileSync(path.join(dirs.downloads, "big.bin"), "utf8"), "partial-");

  mock.setConfig({ scenario: "online" });
  const pullRetry = await run([
    "-s", SERIAL, "pull", "/sdcard/Download/big.bin", `${dirs.downloads}/`,
  ]);
  assert.equal(pullRetry.body.code, 0);
  assert.match(fs.readFileSync(path.join(dirs.downloads, "big.bin"), "utf8"), /mock-pull:/);

  const apk = path.join(dirs.downloads, "app.apk");
  fs.writeFileSync(apk, "apk");
  mock.setConfig({ scenario: "install-fail" });
  const installFailed = await run(["-s", SERIAL, "install", "-r", apk]);
  assert.equal(installFailed.body.code, 1);
  assert.match(installFailed.body.stdout, /Failure \[/);
  mock.setConfig({ scenario: "online" });
  assert.match((await run(["-s", SERIAL, "install", "-r", apk])).body.stdout, /Success/);
});

test("adb 文件不存在：500 中文提示，之后正常请求不受影响", async (t) => {
  if (skipOnWindows(t)) return;
  const { mock, run } = await startMockApp(t);
  const missing = await run(["devices"], 5_000, path.join(mock.binDir, "nope", "adb"));
  assert.equal(missing.status, 500);
  assert.match(missing.body.error, /启动 .* 失败/);
  assert.match(missing.body.error, CHINESE);
  assert.equal((await run(["devices"])).body.code, 0);
});

test("huge-output：输出被上限截断，服务不崩", async (t) => {
  if (skipOnWindows(t)) return;
  const { mock, run } = await startMockApp(t, { scenario: "huge-output" });
  const huge = await run(["-s", SERIAL, "shell", "echo", "x"], 20_000);
  assert.equal(huge.status, 200);
  assert.ok(huge.body.stdout.length <= 16 * 1024 * 1024, "stdout 不应超过 16MB 上限");
  assert.ok(huge.body.stdout.length > 1024 * 1024, "应确实收到大量输出");
  mock.setConfig({ scenario: "online" });
  assert.equal((await run(["devices"])).body.code, 0);
});

test("scrcpy 正常启停：running 状态、ADB 环境注入、录屏收尾", async (t) => {
  if (skipOnWindows(t)) return;
  const { base, mock, dirs, post } = await startMockApp(t);
  const recordPath = path.join(dirs.desktop, "手机录屏.mp4");

  const started = await post("/api/scrcpy/start", {
    program: mock.scrcpy,
    args: ["-s", SERIAL, "--record", recordPath],
    adbPath: mock.adb,
  });
  assert.equal(started.status, 200);
  assert.deepEqual(started.body, { ok: true });
  await waitFor(async () => {
    const { running } = await (await fetch(`${base}/api/scrcpy/running`)).json();
    return running === true;
  });
  // 等假 scrcpy 把启动日志写完，断言参数与 ADB 注入。
  await waitFor(() => mock.readLog().some((e) => e.event === "start"));
  const startEntry = mock.readLog().find((e) => e.event === "start");
  assert.deepEqual(startEntry.argv, ["-s", SERIAL, "--record", recordPath]);
  assert.equal(startEntry.adbEnv, mock.adb);

  const stopped = await post("/api/scrcpy/stop", {});
  assert.deepEqual(stopped.body, { ok: true });
  const { running } = await (await fetch(`${base}/api/scrcpy/running`)).json();
  assert.equal(running, false);
  assert.match(fs.readFileSync(recordPath, "utf8"), /mock-record-finalized/);
});

test("scrcpy 启动后立即退出：running 回落 false，可再次启动", async (t) => {
  if (skipOnWindows(t)) return;
  const { base, mock, post } = await startMockApp(t, {
    scenario: "scrcpy-exit-immediately",
  });
  const started = await post("/api/scrcpy/start", {
    program: mock.scrcpy,
    args: ["-s", SERIAL],
    adbPath: mock.adb,
  });
  assert.equal(started.status, 200); // spawn 成功即 ok，退出由 running 观察
  await waitFor(async () => {
    const { running } = await (await fetch(`${base}/api/scrcpy/running`)).json();
    return running === false;
  });

  mock.setConfig({ scenario: "online" });
  const restarted = await post("/api/scrcpy/start", {
    program: mock.scrcpy,
    args: ["-s", SERIAL],
    adbPath: mock.adb,
  });
  assert.equal(restarted.status, 200);
  await waitFor(async () => {
    const { running } = await (await fetch(`${base}/api/scrcpy/running`)).json();
    return running === true;
  });
  await post("/api/scrcpy/stop", {});
});

test("scrcpy 程序不存在：500 中文提示、running false、之后可正常启动", async (t) => {
  if (skipOnWindows(t)) return;
  const { base, mock, post } = await startMockApp(t);
  const failed = await post("/api/scrcpy/start", {
    program: path.join(mock.binDir, "nope", "scrcpy"),
    args: ["-s", SERIAL],
    adbPath: null,
  });
  assert.equal(failed.status, 500);
  assert.equal(failed.body.ok, false);
  assert.match(failed.body.error, /启动 scrcpy 失败/);
  assert.match(failed.body.error, CHINESE);
  const { running } = await (await fetch(`${base}/api/scrcpy/running`)).json();
  assert.equal(running, false);

  const started = await post("/api/scrcpy/start", {
    program: mock.scrcpy,
    args: ["-s", SERIAL],
    adbPath: mock.adb,
  });
  assert.equal(started.status, 200);
  await post("/api/scrcpy/stop", {});
});

test("回归：并发 scrcpy start 不泄漏进程，stop 后全部退出", async (t) => {
  if (skipOnWindows(t)) return;
  const { mock, post } = await startMockApp(t);
  const [first, second] = await Promise.all([
    post("/api/scrcpy/start", { program: mock.scrcpy, args: ["-s", SERIAL], adbPath: mock.adb }),
    post("/api/scrcpy/start", { program: mock.scrcpy, args: ["-s", SERIAL], adbPath: mock.adb }),
  ]);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  // 等存活的那个把启动日志写完，再停。
  await waitFor(() => mock.readLog().some((e) => e.event === "start"));
  await new Promise((resolve) => setTimeout(resolve, 300));
  await post("/api/scrcpy/stop", {});
  await new Promise((resolve) => setTimeout(resolve, 300));
  const pids = mock.readLog().filter((e) => e.event === "start").map((e) => e.pid);
  assert.ok(pids.length >= 1);
  for (const pid of pids) {
    assert.throws(
      () => process.kill(pid, 0),
      /ESRCH/,
      `scrcpy 进程 ${pid} 应已退出，不应泄漏`,
    );
  }
});

test("scrcpy 忽略 SIGTERM：stop 超时后强杀（manager 注入短超时）", async (t) => {
  if (skipOnWindows(t)) return;
  const root = makeTempDir(t);
  const mock = installMockTools(root, { config: { scenario: "scrcpy-ignore-sigterm" } });
  const manager = createScrcpyManager({
    platform: "linux",
    stopTimeoutMs: 300,
    env: { ...process.env, ...mock.env() },
  });
  await manager.start({ program: mock.scrcpy, args: ["-s", SERIAL], adbPath: mock.adb });
  await waitFor(() => mock.readLog().some((e) => e.event === "start"));
  assert.equal(manager.running(), true);
  const started = Date.now();
  await manager.stop();
  assert.ok(Date.now() - started >= 280, "应先等优雅停止超时再强杀");
  assert.equal(manager.running(), false);
  const pid = mock.readLog().find((e) => e.event === "start").pid;
  assert.throws(() => process.kill(pid, 0), /ESRCH/);
  // 强杀后可再次启动（回到可重连状态）。
  mock.setConfig({ scenario: "online" });
  await manager.start({ program: mock.scrcpy, args: ["-s", SERIAL], adbPath: mock.adb });
  assert.equal(manager.running(), true);
  await manager.stop();
});
