/**
 * 假 adb/scrcpy 自身的测试：node --test tests/mock-adb/mock-adb.test.mjs
 * 验证每个场景的输出形态、配置切换、状态推进与调用记录，
 * 保证上层集成测试用的假工具本身可信。
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  installMockTools,
  MOCK_ADB_SCRIPT,
  MOCK_SCRCPY_SCRIPT,
} from "./install.mjs";
import { SCENARIOS } from "./mock-tool.mjs";

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "twinlink-mock-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** 跑一次假工具，返回 { code, stdout, stderr }（stdout 为 Buffer 版另存 raw）。 */
function runMock(script, args, env = {}, { timeoutMs = 10_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const outChunks = [];
    const errChunks = [];
    child.stdout.on("data", (chunk) => outChunks.push(chunk));
    child.stderr.on("data", (chunk) => errChunks.push(chunk));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`mock 超时未退出：${args.join(" ")}`));
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const raw = Buffer.concat(outChunks);
      resolve({
        code,
        raw,
        stdout: raw.toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      });
    });
  });
}

const adb = (args, env, options) => runMock(MOCK_ADB_SCRIPT, args, env, options);
const scenario = (name, extra = {}) => ({
  TWINLINK_MOCK_SCENARIO: name,
  ...extra,
});

test("场景清单包含任务要求的全部异常场景", () => {
  for (const name of [
    "online",
    "dropped",
    "unauthorized",
    "offline",
    "timeout",
    "garbled",
    "multi",
    "ip-changed",
    "pair-fail",
    "push-interrupt",
    "pull-interrupt",
    "scrcpy-exit-immediately",
  ]) {
    assert.ok(name in SCENARIOS, `缺场景 ${name}`);
  }
});

test("online：devices/mdns/shell 常用命令形态", async () => {
  const devices = await adb(["devices", "-l"], scenario("online"));
  assert.equal(devices.code, 0);
  assert.match(devices.stdout, /List of devices attached/);
  assert.match(devices.stdout, /192\.168\.1\.10:37123\tdevice .*model:Demo_Phone/);

  const mdns = await adb(["mdns", "services"], scenario("online"));
  assert.match(mdns.stdout, /_adb-tls-pairing\._tcp\t192\.168\.1\.10:37123/);
  assert.match(mdns.stdout, /_adb-tls-connect\._tcp\t192\.168\.1\.10:40001/);

  const serial = "192.168.1.10:37123";
  const battery = await adb(
    ["-s", serial, "shell", "dumpsys", "battery"],
    scenario("online"),
  );
  assert.match(battery.stdout, /level: 86/);
  const df = await adb(["-s", serial, "shell", "df", "-k", "/sdcard"], scenario("online"));
  assert.match(df.stdout, /120000000/);
  const pkgs = await adb(
    ["-s", serial, "shell", "pm", "list", "packages", "-3"],
    scenario("online"),
  );
  assert.match(pkgs.stdout, /package:com\.tencent\.mm/);
  const stat = await adb(
    ["-s", serial, "shell", "for f in '/sdcard/Download'/*; do stat -c '%F|%Y|%s|%n' \"$f\"; done"],
    scenario("online"),
  );
  assert.match(stat.stdout, /directory\|\d+\|4096\|\/sdcard\/Download\//);
});

test("dropped/unauthorized/offline/multi 的 devices 输出", async () => {
  const dropped = await adb(["devices", "-l"], scenario("dropped"));
  assert.equal(dropped.stdout.trim(), "List of devices attached");

  const unauth = await adb(["devices", "-l"], scenario("unauthorized"));
  assert.match(unauth.stdout, /XYZ987\tunauthorized/);

  const offline = await adb(["devices", "-l"], scenario("offline"));
  assert.match(offline.stdout, /192\.168\.1\.10:37123\toffline/);

  const multi = await adb(["devices", "-l"], scenario("multi"));
  const lines = multi.stdout.trim().split("\n").slice(1);
  assert.equal(lines.length, 4);
  assert.match(multi.stdout, /R5CX123ABC\tdevice/);
  assert.match(multi.stdout, /unauthorized/);
  assert.match(multi.stdout, /offline/);
});

test("strictSerial：不存在/未授权/offline 设备的 shell 报错形态", async () => {
  const missing = await adb(
    ["-s", "NOPE", "shell", "dumpsys", "battery"],
    scenario("online"),
  );
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /device 'NOPE' not found/);

  const unauth = await adb(
    ["-s", "XYZ987", "shell", "dumpsys", "battery"],
    scenario("unauthorized"),
  );
  assert.equal(unauth.code, 1);
  assert.match(unauth.stderr, /device unauthorized/);

  const offline = await adb(
    ["-s", "192.168.1.10:37123", "shell", "dumpsys", "battery"],
    scenario("offline"),
  );
  assert.equal(offline.code, 1);
  assert.match(offline.stderr, /device offline/);
});

test("pair 成功/失败、expectedCode 校验", async () => {
  const ok = await adb(["pair", "192.168.1.10:37123", "123456"], scenario("online"));
  assert.equal(ok.code, 0);
  assert.match(ok.stdout, /Successfully paired to 192\.168\.1\.10:37123/);

  const fail = await adb(["pair", "192.168.1.10:37123", "123456"], scenario("pair-fail"));
  assert.equal(fail.code, 1);
  assert.match(fail.stdout, /Failed: Unable to start pairing client/);

  const wrongCode = await adb(["pair", "192.168.1.10:37123", "000000"], {
    TWINLINK_MOCK_CONFIG_JSON: JSON.stringify({
      scenario: "online",
      pair: { expectedCode: "123456" },
    }),
  });
  assert.equal(wrongCode.code, 1);
});

test("connect 成功/失败（失败退出码为 0，与真 adb 一致）", async () => {
  const ok = await adb(["connect", "192.168.1.10:40001"], scenario("online"));
  assert.equal(ok.code, 0);
  assert.match(ok.stdout, /^connected to 192\.168\.1\.10:40001/);

  const fail = await adb(["connect", "192.168.1.10:40001"], scenario("connect-fail"));
  assert.equal(fail.code, 0);
  assert.match(fail.stdout, /failed to connect to .* Connection refused/);
});

test("ip-changed：mdns 地址推进、旧 IP 被拒、新 IP 连上并出现在 devices", async (t) => {
  const dir = makeTempDir(t);
  const env = {
    ...scenario("ip-changed"),
    TWINLINK_MOCK_STATE: path.join(dir, "state.json"),
  };
  const first = await adb(["mdns", "services"], env);
  assert.match(first.stdout, /192\.168\.1\.10:40001/);
  const refused = await adb(["connect", "192.168.1.10:40001"], env);
  assert.match(refused.stdout, /failed to connect/);

  const second = await adb(["mdns", "services"], env);
  assert.match(second.stdout, /192\.168\.1\.99:40001/);
  const connected = await adb(["connect", "192.168.1.99:40001"], env);
  assert.match(connected.stdout, /connected to 192\.168\.1\.99:40001/);

  const devices = await adb(["devices", "-l"], env);
  assert.match(devices.stdout, /192\.168\.1\.99:40001\tdevice/);

  const again = await adb(["connect", "192.168.1.99:40001"], env);
  assert.match(again.stdout, /already connected to/);
  const dropped = await adb(["disconnect", "192.168.1.99:40001"], env);
  assert.match(dropped.stdout, /disconnected 192\.168\.1\.99:40001/);
  const after = await adb(["devices", "-l"], env);
  assert.doesNotMatch(after.stdout, /192\.168\.1\.99/);
});

test("flaky：devices 序列在线→空→unauthorized→在线", async (t) => {
  const dir = makeTempDir(t);
  const env = {
    ...scenario("flaky"),
    TWINLINK_MOCK_STATE: path.join(dir, "state.json"),
  };
  assert.match((await adb(["devices"], env)).stdout, /\tdevice/);
  assert.equal((await adb(["devices"], env)).stdout.trim(), "List of devices attached");
  assert.match((await adb(["devices"], env)).stdout, /unauthorized/);
  assert.match((await adb(["devices"], env)).stdout, /\tdevice/);
  // 序列耗尽后重复最后一项。
  assert.match((await adb(["devices"], env)).stdout, /\tdevice/);
});

test("push/pull 成功与中断：退出码、文案、半截文件", async (t) => {
  const dir = makeTempDir(t);
  const local = path.join(dir, "报告 final.pdf");
  fs.writeFileSync(local, "hello");
  const serial = "192.168.1.10:37123";

  const pushed = await adb(
    ["-s", serial, "push", local, "/sdcard/Download/"],
    scenario("online"),
  );
  assert.equal(pushed.code, 0);
  assert.match(pushed.stdout, /1 file pushed/);

  const pushBroken = await adb(
    ["-s", serial, "push", local, "/sdcard/Download/"],
    scenario("push-interrupt"),
  );
  assert.equal(pushBroken.code, 1);
  assert.match(pushBroken.stderr, /failed to copy .* Broken pipe/);

  const missing = await adb(
    ["-s", serial, "push", path.join(dir, "不存在.txt"), "/sdcard/Download/"],
    scenario("online"),
  );
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /cannot stat/);

  const destDir = path.join(dir, "downloads");
  fs.mkdirSync(destDir);
  const pulled = await adb(
    ["-s", serial, "pull", "/sdcard/Download/报告 final.pdf", `${destDir}/`],
    scenario("online"),
  );
  assert.equal(pulled.code, 0);
  assert.equal(
    fs.readFileSync(path.join(destDir, "报告 final.pdf"), "utf8"),
    "mock-pull:/sdcard/Download/报告 final.pdf\n",
  );

  const pullBroken = await adb(
    ["-s", serial, "pull", "/sdcard/Download/big.bin", `${destDir}/`],
    scenario("pull-interrupt"),
  );
  assert.equal(pullBroken.code, 1);
  assert.equal(fs.readFileSync(path.join(destDir, "big.bin"), "utf8"), "partial-");
});

test("install 成功/失败、未知命令", async (t) => {
  const dir = makeTempDir(t);
  const apk = path.join(dir, "app.apk");
  fs.writeFileSync(apk, "apk");
  const serial = "192.168.1.10:37123";
  const ok = await adb(["-s", serial, "install", "-r", apk], scenario("online"));
  assert.equal(ok.code, 0);
  assert.match(ok.stdout, /Success/);
  const fail = await adb(["-s", serial, "install", "-r", apk], scenario("install-fail"));
  assert.equal(fail.code, 1);
  assert.match(fail.stdout, /Failure \[INSTALL_FAILED/);

  const unknown = await adb(["frobnicate"], scenario("online"));
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /unknown command frobnicate/);
});

test("garbled 输出含非法 UTF-8 字节；daemon-fail 退出码 1", async () => {
  const garbled = await adb(["devices", "-l"], scenario("garbled"));
  assert.equal(garbled.code, 0);
  assert.ok(garbled.raw.includes(0xff), "应含非法字节 0xff");
  // 按 UTF-8 解码会出现替换字符，上层解析不应崩。
  assert.ok(garbled.stdout.includes("\uFFFD"));

  const daemon = await adb(["devices", "-l"], scenario("daemon-fail"));
  assert.equal(daemon.code, 1);
  assert.match(daemon.stderr, /cannot connect to daemon/);
});

test("timeout 场景 delayMs 可被配置改小；overrides 替换输出", async () => {
  const started = Date.now();
  const slow = await adb(["devices"], {
    TWINLINK_MOCK_CONFIG_JSON: JSON.stringify({ scenario: "timeout", delayMs: 300 }),
  });
  assert.equal(slow.code, 0);
  assert.ok(Date.now() - started >= 280, "应真的睡了约 300ms");

  const overridden = await adb(["devices"], {
    TWINLINK_MOCK_CONFIG_JSON: JSON.stringify({
      overrides: { devices: { stdout: "自定义输出\n", code: 3 } },
    }),
  });
  assert.equal(overridden.code, 3);
  assert.equal(overridden.stdout, "自定义输出\n");
});

test("huge-output 大输出不被 process.exit 截断", async () => {
  const huge = await adb(
    ["-s", "192.168.1.10:37123", "shell", "echo", "x"],
    scenario("huge-output"),
    { timeoutMs: 20_000 },
  );
  assert.equal(huge.code, 0);
  assert.equal(huge.raw.length, 17 * 1024 * 1024);
});

test("配置文件现读：改文件即切换场景；调用记录落盘", async (t) => {
  const dir = makeTempDir(t);
  const mock = installMockTools(dir, { config: { scenario: "online" } });
  const env = {
    TWINLINK_MOCK_CONFIG: mock.configPath,
    TWINLINK_MOCK_LOG: mock.logPath,
    TWINLINK_MOCK_STATE: mock.statePath,
  };
  assert.match((await adb(["devices", "-l"], env)).stdout, /\tdevice/);
  mock.setConfig({ scenario: "dropped" });
  assert.equal(
    (await adb(["devices", "-l"], env)).stdout.trim(),
    "List of devices attached",
  );
  mock.setConfig({ scenario: "online" });
  assert.match((await adb(["devices", "-l"], env)).stdout, /\tdevice/);

  const log = mock.readLog();
  assert.equal(log.length, 3);
  assert.deepEqual(log[0].argv, ["devices", "-l"]);
  assert.equal(log[0].tool, "adb");
  assert.equal(log[0].sub, "devices");
  assert.equal(log[1].scenario, "dropped");
});

test("installMockTools 复制出的 bin/adb、bin/scrcpy 可直接执行（POSIX）", async (t) => {
  if (process.platform === "win32") {
    t.skip("Windows 无扩展名脚本不能直接 spawn，见 README 平台限制");
    return;
  }
  const dir = makeTempDir(t);
  const mock = installMockTools(dir);
  const runDirect = (program, args) =>
    new Promise((resolve, reject) => {
      const child = spawn(program, args, {
        env: { ...process.env, ...mock.env() },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const chunks = [];
      child.stdout.on("data", (chunk) => chunks.push(chunk));
      child.on("error", reject);
      child.on("close", (code) =>
        resolve({ code, stdout: Buffer.concat(chunks).toString("utf8") }),
      );
    });
  const devices = await runDirect(mock.adb, ["devices", "-l"]);
  assert.equal(devices.code, 0);
  assert.match(devices.stdout, /Demo_Phone/);
  const version = await runDirect(mock.scrcpy, ["--version"]);
  assert.equal(version.code, 0);
  assert.match(version.stdout, /scrcpy 3\./);
});

test("scrcpy 长驻：SIGTERM 优雅退出、录屏文件收尾、日志含信号与 ADB 环境", async (t) => {
  const dir = makeTempDir(t);
  const logPath = path.join(dir, "log.jsonl");
  const recordPath = path.join(dir, "录屏.mp4");
  const child = spawn(
    process.execPath,
    [MOCK_SCRCPY_SCRIPT, "-s", "192.168.1.10:37123", "--record", recordPath],
    {
      env: {
        ...process.env,
        TWINLINK_MOCK_SCENARIO: "online",
        TWINLINK_MOCK_LOG: logPath,
        ADB: "/mock/bin/adb",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  t.after(() => child.kill("SIGKILL"));
  // 等启动日志落盘再发信号，避免竞态。
  await waitFor(() => fs.existsSync(logPath) && fs.readFileSync(logPath, "utf8").includes('"start"'));
  child.kill("SIGTERM");
  const code = await new Promise((resolve) => child.on("close", resolve));
  if (process.platform !== "win32") assert.equal(code, 0);
  assert.match(fs.readFileSync(recordPath, "utf8"), /mock-record-finalized/);
  const entries = fs
    .readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(entries[0].adbEnv, "/mock/bin/adb");
  assert.deepEqual(entries[0].argv.slice(0, 2), ["-s", "192.168.1.10:37123"]);
  if (process.platform !== "win32") {
    assert.ok(entries.some((e) => e.event === "signal" && e.signal === "SIGTERM"));
  }
});

test("scrcpy 立即退出：退出码与 stderr", async () => {
  const result = await runMock(
    MOCK_SCRCPY_SCRIPT,
    ["-s", "192.168.1.10:37123"],
    scenario("scrcpy-exit-immediately"),
  );
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Could not find any ADB device/);
});

async function waitFor(predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("waitFor 超时");
}
