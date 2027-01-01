/**
 * 手机 App 随包 APK 后端单测：node --test tests/companion-apk.test.mjs（web/ 目录）。
 * 假 adb 记录参数，验证一键推送真跑 adb -s <serial> install -r <随包 APK>，
 * 且只装随包文件（前端传的任意路径不被采用）。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createApp } from "../server/api.mjs";
import {
  companionApkInfo,
  installCompanionApk,
  validateSerial,
} from "../server/companion-apk.mjs";

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "twinlink-apk-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeAdb(dir, logFile) {
  const file = path.join(dir, "adb");
  fs.writeFileSync(
    file,
    `#!/usr/bin/env node\nrequire("fs").appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(process.argv.slice(2)) + "\\n");\nconsole.log("Performing Streamed Install\\nSuccess");\n`,
    { mode: 0o755 },
  );
  return file;
}

test("随包 APK 信息：有则报路径大小，缺失如实 available=false", (t) => {
  const dir = makeTempDir(t);
  const apk = path.join(dir, "TwinLink-companion.apk");
  fs.writeFileSync(apk, "fake-apk-bytes");
  const info = companionApkInfo({ env: { TWINLINK_COMPANION_APK: apk } });
  assert.equal(info.available, true);
  assert.equal(info.path, apk);
  assert.equal(info.size, 14);
  assert.equal(info.fileName, "TwinLink-companion.apk");

  const missing = companionApkInfo({
    env: { TWINLINK_COMPANION_APK: path.join(dir, "nope.apk") },
  });
  assert.equal(missing.available, false);
  assert.equal(missing.path, null);
});

test("serial 校验挡参数注入", () => {
  assert.equal(validateSerial("192.168.1.10:37123"), "192.168.1.10:37123");
  assert.throws(() => validateSerial("-s"));
  assert.throws(() => validateSerial("a b"));
  assert.throws(() => validateSerial(""));
  assert.throws(() => validateSerial("x;rm -rf /"));
});

test("一键推送：真跑 adb install 随包 APK（假 adb 记录参数）", async (t) => {
  const dir = makeTempDir(t);
  const apk = path.join(dir, "TwinLink-companion.apk");
  fs.writeFileSync(apk, "fake");
  const logFile = path.join(dir, "adb.log");
  const adb = makeFakeAdb(dir, logFile);
  const result = await installCompanionApk(
    { serial: "192.168.1.10:37123", adbPath: adb },
    { env: { TWINLINK_COMPANION_APK: apk } },
  );
  assert.equal(result.code, 0);
  assert.match(result.stdout, /Success/);
  const calls = fs.readFileSync(logFile, "utf8").trim().split("\n").map(JSON.parse);
  assert.deepEqual(calls, [["-s", "192.168.1.10:37123", "install", "-r", apk]]);
});

test("随包 APK 缺失时拒绝安装并说清原因", async (t) => {
  const dir = makeTempDir(t);
  await assert.rejects(
    installCompanionApk(
      { serial: "R5CX123ABC", adbPath: "/bin/true" },
      { env: { TWINLINK_COMPANION_APK: path.join(dir, "nope.apk") } },
    ),
    /随包 APK 没找到/,
  );
});

test("HTTP：apk-info / install-apk / apk 下载入口", async (t) => {
  const dir = makeTempDir(t);
  const apk = path.join(dir, "TwinLink-companion.apk");
  fs.writeFileSync(apk, "fake-apk-bytes");
  const logFile = path.join(dir, "adb.log");
  const adb = makeFakeAdb(dir, logFile);
  const dirs = {
    desktop: path.join(dir, "Desktop"),
    downloads: path.join(dir, "Downloads"),
    cache: path.join(dir, "cache"),
  };
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
  const app = createApp({
    logger: { log() {} },
    dirs,
    env: { ...process.env, TWINLINK_COMPANION_APK: apk },
  });
  const address = await app.listen(0, "127.0.0.1");
  t.after(() => app.close());
  const base = `http://127.0.0.1:${address.port}`;

  const info = await (await fetch(`${base}/api/companion/apk-info`)).json();
  assert.equal(info.available, true);
  assert.equal(info.fileName, "TwinLink-companion.apk");

  const installed = await (
    await fetch(`${base}/api/companion/install-apk`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ serial: "R5CX123ABC", adbPath: adb }),
    })
  ).json();
  assert.equal(installed.code, 0);
  assert.match(installed.stdout, /Success/);

  const badSerial = await fetch(`${base}/api/companion/install-apk`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ serial: "-s evil", adbPath: adb }),
  });
  assert.equal(badSerial.status, 400);

  const download = await fetch(`${base}/api/companion/apk`);
  assert.equal(download.status, 200);
  assert.match(download.headers.get("content-disposition") ?? "", /TwinLink-companion\.apk/);
  assert.equal(await download.text(), "fake-apk-bytes");
});
