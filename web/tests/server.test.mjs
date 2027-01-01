/**
 * 网页版后端单测：node --test tests/server.test.mjs（在 web/ 目录）。
 * 用假 adb/scrcpy 脚本与注入的目录/代理 exec，不碰真手机、不改真系统设置。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createApp } from "../server/api.mjs";
import { resolveAuth, tokenMatches } from "../server/auth.mjs";
import {
  isUnderDir,
  knownDirs,
  parseUserShellFolders,
  sanitizeFilename,
} from "../server/dirs.mjs";
import {
  createProxyService,
  isTunInterfaceName,
  lanProbeTarget,
  mergeLanBypass,
  missingLanBypass,
  parseIfconfig,
  parseMacProxy,
  parseRouteGetInterface,
  parseWindowsProxy,
  parseWindowsTunProbe,
} from "../server/proxy.mjs";
import {
  extractPhonePaths,
  phonePathAllowed,
  validateRunRequest,
  validateScrcpyStart,
} from "../server/runner.mjs";
import { resolveTool, toolStatus } from "../server/tools.mjs";

/* ---------------- 测试夹具 ---------------- */

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "twinlink-web-test-"));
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

/** 写一个假工具脚本（Node shebang），行为由脚本体决定。 */
function makeFakeTool(dir, name, body) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
  return file;
}

const FAKE_ADB = `
const args = process.argv.slice(2);
if (args.includes("sleep")) {
  setTimeout(() => console.log("slept"), 5000);
} else if (args[0] === "devices") {
  console.log("List of devices attached\\n192.168.1.10:37123\\tdevice model:Demo_Phone");
} else {
  console.log(JSON.stringify(args));
}
`;

const FAKE_SCRCPY = `
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 1000);
`;

async function startApp(t, options = {}) {
  const app = createApp({ logger: { log() {} }, ...options });
  const address = await app.listen(0, "127.0.0.1");
  t.after(() => app.close());
  return { app, base: `http://127.0.0.1:${address.port}` };
}

function postJson(base, route, body, headers = {}) {
  return fetch(`${base}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

/** 原始 HTTP 请求（可自定义 Host 头，fetch 不让改）。 */
function rawRequest(base, { method = "GET", path: reqPath = "/", headers = {} } = {}) {
  const { hostname, port } = new URL(base);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname, port, method, path: reqPath, headers },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/* ---------------- dirs / 文件名消毒 ---------------- */

test("knownDirs 默认推导与环境变量覆盖", () => {
  const dirs = knownDirs({
    env: {},
    platform: "darwin",
    home: "/Users/you",
    tmp: "/tmp",
  });
  assert.deepEqual(dirs, {
    desktop: "/Users/you/Desktop",
    downloads: "/Users/you/Downloads",
    cache: "/tmp/twinlink-web",
  });
  const overridden = knownDirs({
    env: { TWINLINK_CACHE_DIR: "/data/cache" },
    platform: "linux",
    home: "/home/you",
    tmp: "/tmp",
  });
  assert.equal(overridden.cache, "/data/cache");
});

test("knownDirs Windows 桌面/下载被重定向时读 User Shell Folders", () => {
  // 真机形态：桌面在 D 盘，下载仍是 %USERPROFILE% 展开式。
  const regOutput = [
    "",
    "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders",
    "    Desktop    REG_EXPAND_SZ    D:\\Users\\Administrator\\Desktop",
    "    {374DE290-123F-4565-9164-39C4925E467B}    REG_EXPAND_SZ    %USERPROFILE%\\Downloads",
    "    Personal    REG_EXPAND_SZ    D:\\Users\\Administrator\\Documents",
    "",
  ].join("\r\n");
  assert.deepEqual(
    parseUserShellFolders(regOutput, { USERPROFILE: "C:\\Users\\Administrator" }),
    {
      desktop: "D:\\Users\\Administrator\\Desktop",
      downloads: "C:\\Users\\Administrator\\Downloads",
    },
  );
  const dirs = knownDirs({
    env: { USERPROFILE: "C:\\Users\\Administrator" },
    platform: "win32",
    home: "C:\\Users\\Administrator",
    tmp: "C:\\Users\\Administrator\\AppData\\Local\\Temp",
    shellFoldersOutput: regOutput,
  });
  assert.equal(dirs.desktop, "D:\\Users\\Administrator\\Desktop");
  assert.equal(dirs.downloads, "C:\\Users\\Administrator\\Downloads");
  // 注册表读不到时回退 homedir 拼接，不崩。
  const fallback = knownDirs({
    env: {},
    platform: "win32",
    home: "C:\\Users\\you",
    tmp: "C:\\Temp",
    shellFoldersOutput: "",
  });
  assert.equal(fallback.desktop, "C:\\Users\\you\\Desktop");
});

test("isUnderDir 按段判断，防前缀冒充与穿越", () => {
  assert.equal(isUnderDir("/a/Downloads", "/a/Downloads", "linux"), true);
  assert.equal(isUnderDir("/a/Downloads/x.txt", "/a/Downloads", "linux"), true);
  assert.equal(isUnderDir("/a/DownloadsEvil/x", "/a/Downloads", "linux"), false);
  assert.equal(isUnderDir("/a/Downloads/../secret", "/a/Downloads", "linux"), false);
  assert.equal(isUnderDir("relative/path", "/a/Downloads", "linux"), false);
  // Windows 路径在 Linux 上也可测：大小写不敏感、反斜杠语义。
  assert.equal(
    isUnderDir("C:\\Users\\you\\Downloads\\a.txt", "c:\\users\\you\\downloads", "win32"),
    true,
  );
  assert.equal(
    isUnderDir("C:\\Users\\you\\DownloadsEvil\\a.txt", "C:\\Users\\you\\Downloads", "win32"),
    false,
  );
});

test("sanitizeFilename 防穿越、保留中文", () => {
  assert.equal(sanitizeFilename("../../evil.txt"), "evil.txt");
  assert.equal(sanitizeFilename("..\\..\\evil.apk"), "evil.apk");
  assert.equal(sanitizeFilename("照片 01.jpg"), "照片 01.jpg");
  assert.equal(sanitizeFilename("a/b/c.txt"), "c.txt");
  assert.equal(sanitizeFilename(".."), "file");
  assert.equal(sanitizeFilename(""), "file");
  assert.equal(sanitizeFilename('a<b>c:d"e.txt'), "a_b_c_d_e.txt");
});

/* ---------------- auth ---------------- */

test("resolveAuth：本机可选码，局域网必须有码", () => {
  assert.deepEqual(resolveAuth({}), { lan: false, token: null, generated: false });
  assert.equal(resolveAuth({ TWINLINK_TOKEN: "abc" }).token, "abc");
  const lan = resolveAuth({ TWINLINK_LAN: "1" });
  assert.equal(lan.lan, true);
  assert.match(lan.token, /^\d{6}$/);
  assert.equal(lan.generated, true);
  const lanFixed = resolveAuth({ TWINLINK_LAN: "1", TWINLINK_TOKEN: "123456" });
  assert.equal(lanFixed.token, "123456");
  assert.equal(lanFixed.generated, false);
});

test("tokenMatches 常量时间比较语义", () => {
  assert.equal(tokenMatches("123456", "123456"), true);
  assert.equal(tokenMatches("123457", "123456"), false);
  assert.equal(tokenMatches("", "123456"), false);
  assert.equal(tokenMatches(null, "123456"), false);
});

/* ---------------- 工具解析 ---------------- */

test("toolStatus：configured 优先，缺失回退 PATH，再缺失报 missing", (t) => {
  const root = makeTempDir(t);
  const binDir = path.join(root, "bin");
  const customDir = path.join(root, "custom");
  fs.mkdirSync(binDir);
  fs.mkdirSync(customDir);
  const pathAdb = makeFakeTool(binDir, "adb", "");
  const customAdb = makeFakeTool(customDir, "adb", "");
  const env = { PATH: binDir };

  let status = toolStatus({ adbConfigured: customAdb, env, platform: "linux" });
  assert.equal(status.adb, customAdb);
  assert.equal(status.adbSource, "configured");
  assert.equal(status.scrcpy, null);
  assert.equal(status.scrcpySource, "missing");

  // 配置路径不存在：回退 PATH，不假装 configured。
  status = toolStatus({
    adbConfigured: path.join(root, "nope", "adb"),
    env,
    platform: "linux",
  });
  assert.equal(status.adb, pathAdb);
  assert.equal(status.adbSource, "path");

  // 环境变量指定。
  status = toolStatus({
    env: { PATH: "", TWINLINK_ADB: customAdb },
    platform: "linux",
  });
  assert.equal(status.adb, customAdb);
  assert.equal(status.adbSource, "configured");

  // 把任意程序冒充 adb 配置：文件名不对，不接受。
  const sh = makeFakeTool(customDir, "sh", "");
  const resolved = resolveTool("adb", sh, { env: { PATH: path.dirname(process.execPath) }, platform: "linux" });
  assert.equal(resolved.path, null);
  assert.equal(resolved.source, "missing");
});

/* ---------------- 命令校验 ---------------- */

function validationDirs(t) {
  return makeDirs(makeTempDir(t));
}

test("validateRunRequest：程序白名单与 args 类型", (t) => {
  const dirs = validationDirs(t);
  const ok = (program, args) =>
    validateRunRequest({ program, args }, { dirs, platform: "linux" });
  ok("/opt/homebrew/bin/adb", ["devices", "-l"]);
  ok("scrcpy", ["--version"]);
  ok("C:\\tools\\adb.exe", ["devices"]);
  assert.throws(() => ok("/bin/sh", ["-c", "id"]), /不允许运行/);
  assert.throws(() => ok("reg.exe", ["query", "HKCU"]), /不允许运行/);
  assert.throws(() => ok("adb", "devices"), /字符串数组/);
  assert.throws(() => ok("adb", ["devices", 42]), /字符串数组/);
});

test("手机路径白名单：合法形态放行，越界与穿越拒绝", (t) => {
  const dirs = validationDirs(t);
  const ok = (args) =>
    validateRunRequest({ program: "adb", args }, { dirs, platform: "linux" });
  // 前端真实命令形态：stat 脚本、带引号 rm/mv/mkdir、df 裸 /sdcard、ls。
  ok(["-s", "x", "shell", "for f in '/sdcard/Download'/*; do [ -e \"$f\" ] && stat -c '%F|%Y|%s|%n' \"$f\"; done"]);
  ok(["-s", "x", "shell", "rm", "-rf", "'/sdcard/DCIM/Camera/照片 01.jpg'"]);
  ok(["-s", "x", "shell", "mv", "'/sdcard/Download/a.txt'", "'/sdcard/Download/b.txt'"]);
  ok(["-s", "x", "shell", "df", "-k", "/sdcard"]);
  ok(["-s", "x", "shell", "ls", "-1", "/sdcard/Pictures/Screenshots"]);
  ok(["-s", "x", "shell", "input", "keyevent", "4"]);
  ok(["-s", "x", "shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", "'https://example.com/a?b=1'"]);

  assert.throws(() => ok(["-s", "x", "shell", "ls", "/sdcard/Android/data"]), /不在允许范围/);
  assert.throws(() => ok(["-s", "x", "shell", "rm", "-rf", "'/sdcard/Download/../Android'"]), /不在允许范围/);
  assert.throws(() => ok(["-s", "x", "shell", "ls", "/sdcard/DownloadEvil"]), /不在允许范围/);
  assert.throws(() => ok(["-s", "x", "shell", "rm", "-rf", "/sdcard"]), /不在允许范围/);
  assert.throws(() => ok(["-s", "x", "shell", "rm", "-rf", "/data/data/com.example"]), /系统路径/);
  assert.throws(() => ok(["-s", "x", "shell", "rm", "-rf", "../../etc"]), /相对路径穿越/);
});

test("extractPhonePaths / phonePathAllowed 纯函数", () => {
  assert.deepEqual(extractPhonePaths("'/sdcard/Download/my file.txt'"), [
    "/sdcard/Download/my file.txt",
  ]);
  assert.deepEqual(extractPhonePaths("for f in '/sdcard/DCIM'/*; do"), ["/sdcard/DCIM"]);
  assert.deepEqual(extractPhonePaths("/sdcard/Movies/a.mp4"), ["/sdcard/Movies/a.mp4"]);
  assert.equal(phonePathAllowed("/sdcard/Download"), true);
  assert.equal(phonePathAllowed("/sdcard"), false);
  assert.equal(phonePathAllowed("/sdcard", { allowBareSdcard: true }), true);
});

test("本地路径白名单：push/pull/install/record", (t) => {
  const dirs = validationDirs(t);
  const ok = (program, args) =>
    validateRunRequest({ program, args }, { dirs, platform: "linux" });
  const uploadFile = path.join(dirs.cache, "uploads", "abc123", "a.txt");
  ok("adb", ["-s", "x", "push", uploadFile, "/sdcard/Download/"]);
  ok("adb", ["-s", "x", "push", path.join(dirs.downloads, "a.txt"), "/sdcard/DCIM/"]);
  ok("adb", ["-s", "x", "install", "-r", path.join(dirs.desktop, "app.apk")]);
  ok("adb", ["-s", "x", "pull", "/sdcard/DCIM/a.jpg", path.join(dirs.cache, "thumbs", "a.jpg")]);
  ok("adb", ["-s", "x", "pull", "/sdcard/Download/a.txt", `${dirs.downloads}/`]);
  ok("scrcpy", ["-s", "x", "--record", path.join(dirs.desktop, "录屏.mp4")]);
  // macOS 缓存目录在 /var/folders 下，本地路径不能被手机系统路径规则误杀。
  const macDirs = {
    desktop: "/Users/you/Desktop",
    downloads: "/Users/you/Downloads",
    cache: "/var/folders/ab/cdef/T/twinlink-web",
  };
  validateRunRequest(
    { program: "adb", args: ["-s", "x", "push", "/var/folders/ab/cdef/T/twinlink-web/uploads/k/a.txt", "/sdcard/Download/"] },
    { dirs: macDirs, platform: "darwin" },
  );
  validateRunRequest(
    { program: "adb", args: ["-s", "x", "pull", "/sdcard/DCIM/a.jpg", "/var/folders/ab/cdef/T/twinlink-web/thumbs/a.jpg"] },
    { dirs: macDirs, platform: "darwin" },
  );

  assert.throws(
    () => ok("adb", ["-s", "x", "push", "/etc/passwd", "/sdcard/Download/"]),
    /不在允许范围/,
  );
  assert.throws(
    () => ok("adb", ["-s", "x", "install", "-r", "/tmp/evil.apk"]),
    /不在允许范围/,
  );
  assert.throws(
    () => ok("adb", ["-s", "x", "pull", "/sdcard/Download/a.txt", "/etc/cron.d/x"]),
    /不在允许范围/,
  );
  assert.throws(() => ok("adb", ["-s", "x", "pull", "/sdcard/Download/a.txt"]), /本地目标/);
  assert.throws(
    () => ok("adb", ["-s", "x", "push", "relative.txt", "/sdcard/Download/"]),
    /不在允许范围/,
  );
  assert.throws(
    () => ok("scrcpy", ["--record", "/etc/x.mp4"]),
    /不在允许范围/,
  );
});

test("validateScrcpyStart：程序与 adbPath 必须是对应工具", (t) => {
  const dirs = validationDirs(t);
  validateScrcpyStart(
    { program: "/opt/homebrew/bin/scrcpy", args: ["-s", "x"], adbPath: "/opt/homebrew/bin/adb" },
    { dirs, platform: "linux" },
  );
  assert.throws(
    () =>
      validateScrcpyStart(
        { program: "adb", args: [], adbPath: null },
        { dirs, platform: "linux" },
      ),
    /不允许运行/,
  );
  assert.throws(
    () =>
      validateScrcpyStart(
        { program: "scrcpy", args: [], adbPath: "/bin/sh" },
        { dirs, platform: "linux" },
      ),
    /不允许运行/,
  );
});

/* ---------------- 代理解析 ---------------- */

test("parseMacProxy：web/socks/bypass 样例", () => {
  const proxy = parseMacProxy({
    web: "Enabled: Yes\nServer: 127.0.0.1\nPort: 7897\nAuthenticated Proxy Enabled: 0\n",
    socks: "Enabled: No\nServer: \nPort: 0\n",
    bypass: "127.0.0.1\n192.168.0.0/16\n*.local\n",
  });
  assert.deepEqual(proxy, {
    enabled: true,
    server: "127.0.0.1:7897",
    override: ["127.0.0.1", "192.168.0.0/16", "*.local"],
  });
  const socksOnly = parseMacProxy({
    web: "Enabled: No\nServer: 127.0.0.1\nPort: 7897\n",
    socks: "Enabled: Yes\nServer: 127.0.0.1\nPort: 7890\n",
    bypass: "There aren't any bypass domains set on Wi-Fi.\n",
  });
  assert.equal(socksOnly.enabled, true);
  assert.equal(socksOnly.server, "127.0.0.1:7890");
  assert.deepEqual(socksOnly.override, []);
});

test("parseWindowsProxy：reg query 样例", () => {
  const proxy = parseWindowsProxy(
    [
      "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
      "    ProxyEnable    REG_DWORD    0x1",
      "    ProxyServer    REG_SZ    127.0.0.1:7897",
      "    ProxyOverride    REG_SZ    localhost;127.*;<local>",
      "",
    ].join("\r\n"),
  );
  assert.equal(proxy.enabled, true);
  assert.equal(proxy.server, "127.0.0.1:7897");
  assert.deepEqual(proxy.override, ["localhost", "127.*", "<local>"]);
  const off = parseWindowsProxy("    ProxyEnable    REG_DWORD    0x0\r\n");
  assert.deepEqual(off, { enabled: false, server: "", override: [] });
});

test("mergeLanBypass 保留已有、去重、补齐局域网段", () => {
  const mergedMac = mergeLanBypass(["example.com", "192.168.0.0/16", "EXAMPLE.com"], "darwin");
  assert.deepEqual(mergedMac, [
    "example.com",
    "192.168.0.0/16",
    "10.0.0.0/8",
    "172.16.0.0/12",
    "*.local",
    "<local>",
  ]);
  assert.deepEqual(missingLanBypass(mergedMac, "darwin"), []);
  const mergedWin = mergeLanBypass(["localhost"], "win32");
  assert.equal(mergedWin[0], "localhost");
  assert.ok(mergedWin.includes("192.168.*"));
  assert.ok(mergedWin.includes("172.31.*"));
  assert.deepEqual(missingLanBypass(mergedWin, "win32"), []);
});

test("代理服务 macOS：假 exec 验证写入合并与回读", async () => {
  const calls = [];
  let bypassList = ["example.com"];
  const exec = async (program, args) => {
    calls.push([program, args]);
    if (args[0] === "-getwebproxy") {
      return { code: 0, stdout: "Enabled: Yes\nServer: 127.0.0.1\nPort: 7897\n", stderr: "" };
    }
    if (args[0] === "-getsocksfirewallproxy") {
      return { code: 0, stdout: "Enabled: No\nServer: \nPort: 0\n", stderr: "" };
    }
    if (args[0] === "-getproxybypassdomains") {
      return { code: 0, stdout: `${bypassList.join("\n")}\n`, stderr: "" };
    }
    if (args[0] === "-setproxybypassdomains") {
      bypassList = args.slice(2);
      return { code: 0, stdout: "", stderr: "" };
    }
    return { code: 1, stdout: "", stderr: "unexpected" };
  };
  const service = createProxyService({ platform: "darwin", exec });
  const before = await service.getProxy();
  assert.equal(before.enabled, true);
  assert.equal(before.server, "127.0.0.1:7897");
  assert.ok(before.missing.includes("192.168.0.0/16"));

  const result = await service.applyLanBypass();
  assert.equal(result.ok, true);
  assert.deepEqual(result.missing, []);
  assert.ok(bypassList.includes("example.com")); // 已有条目保留
  assert.ok(bypassList.includes("<local>"));
  assert.ok(calls.some(([, args]) => args[0] === "-setproxybypassdomains"));
});

test("代理服务写入失败：ok:false 带中文提示，不假装成功", async () => {
  const exec = async (_program, args) => {
    if (args[0] === "-setproxybypassdomains") {
      return { code: 1, stdout: "", stderr: "permission denied" };
    }
    if (args[0] === "-getproxybypassdomains") {
      return { code: 0, stdout: "example.com\n", stderr: "" };
    }
    return { code: 0, stdout: "Enabled: Yes\nServer: 127.0.0.1\nPort: 7897\n", stderr: "" };
  };
  const service = createProxyService({ platform: "darwin", exec });
  const result = await service.applyLanBypass();
  assert.equal(result.ok, false);
  assert.match(result.error, /没改成功/);
  assert.ok(result.missing.length > 0);
});

test("代理服务 Windows：假 reg 验证 ProxyOverride 合并格式", async () => {
  let override = "localhost;127.*;<local>";
  const exec = async (program, args) => {
    assert.equal(program, "reg.exe");
    if (args[0] === "query") {
      return {
        code: 0,
        stdout:
          "    ProxyEnable    REG_DWORD    0x1\r\n" +
          "    ProxyServer    REG_SZ    127.0.0.1:7897\r\n" +
          `    ProxyOverride    REG_SZ    ${override}\r\n`,
        stderr: "",
      };
    }
    if (args[0] === "add") {
      override = args[args.indexOf("/d") + 1];
      return { code: 0, stdout: "The operation completed successfully.", stderr: "" };
    }
    return { code: 1, stdout: "", stderr: "unexpected" };
  };
  const service = createProxyService({ platform: "win32", exec });
  const result = await service.applyLanBypass();
  assert.equal(result.ok, true);
  assert.ok(override.startsWith("localhost;127.*;<local>;"));
  assert.ok(override.includes("192.168.*"));
  assert.ok(override.includes("172.16.*"));
});

test("代理服务 Linux：enabled:false 带 note，lan-bypass 如实失败", async () => {
  const service = createProxyService({ platform: "linux" });
  const proxy = await service.getProxy();
  assert.equal(proxy.enabled, false);
  assert.deepEqual(proxy.override, []);
  assert.match(proxy.note, /Linux/);
  const result = await service.applyLanBypass();
  assert.equal(result.ok, false);
  assert.match(result.error, /Linux/);
});

/* ---------------- HTTP 集成 ---------------- */

test("HTTP：tool-status / dirs / run 假 adb 全链路", async (t) => {
  const root = makeTempDir(t);
  const dirs = makeDirs(root);
  const fakeAdb = makeFakeTool(root, "adb", FAKE_ADB);
  const { base } = await startApp(t, {
    dirs,
    env: { PATH: path.dirname(process.execPath), TWINLINK_ADB: fakeAdb },
    platform: "linux",
  });

  const status = await (await fetch(`${base}/api/tool-status?adb=&scrcpy=`)).json();
  assert.equal(status.adb, fakeAdb);
  assert.equal(status.adbSource, "configured");
  assert.equal(status.scrcpySource, "missing");

  const dirsBody = await (await fetch(`${base}/api/dirs`)).json();
  assert.deepEqual(dirsBody, dirs);

  const run = await postJson(base, "/api/run", {
    program: fakeAdb,
    args: ["devices", "-l"],
    timeoutMs: 5000,
  });
  assert.equal(run.status, 200);
  const runBody = await run.json();
  assert.equal(runBody.code, 0);
  assert.match(runBody.stdout, /Demo_Phone/);

  const blocked = await postJson(base, "/api/run", {
    program: "/bin/sh",
    args: ["-c", "id"],
  });
  assert.equal(blocked.status, 400);
  assert.match((await blocked.json()).error, /不允许运行/);

  const badPhone = await postJson(base, "/api/run", {
    program: fakeAdb,
    args: ["-s", "x", "shell", "ls", "/sdcard/Android"],
  });
  assert.equal(badPhone.status, 400);
});

test("HTTP：run 超时 kill 并返回 504", async (t) => {
  const root = makeTempDir(t);
  const dirs = makeDirs(root);
  const fakeAdb = makeFakeTool(root, "adb", FAKE_ADB);
  const { base } = await startApp(t, { dirs, env: { PATH: path.dirname(process.execPath) }, platform: "linux" });
  const res = await postJson(base, "/api/run", {
    program: fakeAdb,
    args: ["sleep"],
    timeoutMs: 1000,
  });
  assert.equal(res.status, 504);
  assert.match((await res.json()).error, /超时/);
});

test("HTTP：token 鉴权（头与查询参数）、Origin 与 Host 检查", async (t) => {
  const root = makeTempDir(t);
  const dirs = makeDirs(root);
  const { base } = await startApp(t, {
    dirs,
    env: { PATH: path.dirname(process.execPath) },
    platform: "linux",
    auth: { lan: true, token: "123456", generated: false },
  });

  assert.equal((await fetch(`${base}/api/dirs`)).status, 401);
  assert.equal(
    (await fetch(`${base}/api/dirs`, { headers: { "x-twinlink-token": "000000" } })).status,
    401,
  );
  assert.equal(
    (await fetch(`${base}/api/dirs`, { headers: { "x-twinlink-token": "123456" } })).status,
    200,
  );
  assert.equal((await fetch(`${base}/api/dirs?token=123456`)).status, 200);
  // 跨站 Origin 即使带对 token 也拒绝。
  assert.equal(
    (
      await fetch(`${base}/api/dirs`, {
        headers: { "x-twinlink-token": "123456", origin: "https://evil.example" },
      })
    ).status,
    403,
  );

  // 本机模式 Host 检查（DNS rebinding 防线）。
  const local = await startApp(t, { dirs, env: { PATH: path.dirname(process.execPath) }, platform: "linux" });
  const evilHost = await rawRequest(local.base, {
    path: "/api/dirs",
    headers: { host: "evil.example:8765" },
  });
  assert.equal(evilHost.status, 403);
  const goodHost = await rawRequest(local.base, {
    path: "/api/dirs",
    headers: { host: "localhost:8765" },
  });
  assert.equal(goodHost.status, 200);
});

test("HTTP：scrcpy start/running/stop（假 scrcpy）", async (t) => {
  const root = makeTempDir(t);
  const dirs = makeDirs(root);
  const fakeScrcpy = makeFakeTool(root, "scrcpy", FAKE_SCRCPY);
  const fakeAdb = makeFakeTool(root, "adb", FAKE_ADB);
  const { base } = await startApp(t, { dirs, env: { PATH: path.dirname(process.execPath) }, platform: "linux" });

  assert.deepEqual(await (await fetch(`${base}/api/scrcpy/running`)).json(), {
    running: false,
    serials: [],
  });
  const started = await postJson(base, "/api/scrcpy/start", {
    program: fakeScrcpy,
    args: ["-s", "192.168.1.10:37123"],
    adbPath: fakeAdb,
  });
  assert.equal(started.status, 200);
  assert.deepEqual(await started.json(), { ok: true });
  assert.deepEqual(await (await fetch(`${base}/api/scrcpy/running`)).json(), {
    running: true,
    serials: ["192.168.1.10:37123"],
  });

  // 再次 start 应停旧起新，仍为 running。
  const restarted = await postJson(base, "/api/scrcpy/start", {
    program: fakeScrcpy,
    args: ["-s", "192.168.1.10:37123"],
    adbPath: null,
  });
  assert.equal(restarted.status, 200);
  assert.deepEqual(await (await fetch(`${base}/api/scrcpy/running`)).json(), {
    running: true,
    serials: ["192.168.1.10:37123"],
  });

  const stopped = await postJson(base, "/api/scrcpy/stop", {});
  assert.deepEqual(await stopped.json(), { ok: true });
  assert.deepEqual(await (await fetch(`${base}/api/scrcpy/running`)).json(), {
    running: false,
    serials: [],
  });

  const badRecord = await postJson(base, "/api/scrcpy/start", {
    program: fakeScrcpy,
    args: ["--record", "/etc/x.mp4"],
    adbPath: null,
  });
  assert.equal(badRecord.status, 400);
});

test("HTTP：scrcpy 多设备独立进程，上限 4 台，断单台不影响其他", async (t) => {
  const root = makeTempDir(t);
  const dirs = makeDirs(root);
  const fakeScrcpy = makeFakeTool(root, "scrcpy", FAKE_SCRCPY);
  const fakeAdb = makeFakeTool(root, "adb", FAKE_ADB);
  const { base } = await startApp(t, { dirs, env: { PATH: path.dirname(process.execPath) }, platform: "linux" });
  const start = (serial) =>
    postJson(base, "/api/scrcpy/start", {
      program: fakeScrcpy,
      args: ["-s", serial, "--window-title", `TwinLink 双生 · ${serial}`],
      adbPath: fakeAdb,
      serial,
    });
  for (const serial of ["10.0.0.1:1", "10.0.0.2:2", "10.0.0.3:3", "10.0.0.4:4"]) {
    assert.equal((await start(serial)).status, 200);
  }
  let running = await (await fetch(`${base}/api/scrcpy/running`)).json();
  assert.equal(running.serials.length, 4);
  // 第 5 台拒绝且人话；已开的重启不占新名额。
  const fifth = await start("10.0.0.5:5");
  assert.equal(fifth.status, 500);
  assert.match((await fifth.json()).error, /最多同时投屏 4 台/);
  assert.equal((await start("10.0.0.1:1")).status, 200);
  // 断单台：其余 3 台照常。
  await postJson(base, "/api/scrcpy/stop", { serial: "10.0.0.2:2" });
  running = await (await fetch(`${base}/api/scrcpy/running`)).json();
  assert.deepEqual(running.serials.sort(), ["10.0.0.1:1", "10.0.0.3:3", "10.0.0.4:4"]);
  const one = await (await fetch(`${base}/api/scrcpy/running?serial=${encodeURIComponent("10.0.0.3:3")}`)).json();
  assert.equal(one.running, true);
});

test("HTTP：prepare-dir 与 reveal 的目录限制", async (t) => {
  const root = makeTempDir(t);
  const dirs = makeDirs(root);
  const opened = [];
  const { base } = await startApp(t, {
    dirs,
    env: { PATH: path.dirname(process.execPath) },
    platform: "linux",
    opener: async (program, args) => opened.push([program, args]),
  });

  const thumbDir = path.join(dirs.cache, "thumbs");
  const prepared = await postJson(base, "/api/prepare-dir", { path: thumbDir });
  assert.equal(prepared.status, 200);
  assert.equal(fs.statSync(thumbDir).isDirectory(), true);

  const outside = await postJson(base, "/api/prepare-dir", { path: "/etc/twinlink" });
  assert.equal(outside.status, 400);

  const file = path.join(dirs.downloads, "a.txt");
  fs.writeFileSync(file, "hi");
  const revealed = await postJson(base, "/api/reveal", { path: file });
  assert.deepEqual(await revealed.json(), { ok: true });
  assert.deepEqual(opened, [["xdg-open", [dirs.downloads]]]);

  const revealOutside = await postJson(base, "/api/reveal", { path: "/etc/passwd" });
  assert.equal(revealOutside.status, 200);
  assert.equal((await revealOutside.json()).ok, false);
});

test("HTTP：upload 消毒落盘、file 读回、越界拒绝、超限 413", async (t) => {
  const root = makeTempDir(t);
  const dirs = makeDirs(root);
  const { base } = await startApp(t, { dirs, env: { PATH: path.dirname(process.execPath) }, platform: "linux" });

  const upload = await fetch(`${base}/api/upload`, {
    method: "POST",
    headers: {
      "content-type": "application/octet-stream",
      "x-filename": encodeURIComponent("../../照片 01.jpg"),
    },
    body: Buffer.from("fake-jpeg-bytes"),
  });
  assert.equal(upload.status, 200);
  const { path: savedPath, name, size } = await upload.json();
  assert.equal(name, "照片 01.jpg");
  assert.equal(size, 15);
  assert.ok(savedPath.startsWith(path.join(dirs.cache, "uploads") + path.sep));
  assert.equal(fs.readFileSync(savedPath, "utf8"), "fake-jpeg-bytes");

  const readBack = await fetch(
    `${base}/api/file?path=${encodeURIComponent(savedPath)}`,
  );
  assert.equal(readBack.status, 200);
  assert.equal(await readBack.text(), "fake-jpeg-bytes");

  const outside = await fetch(
    `${base}/api/file?path=${encodeURIComponent(path.join(dirs.downloads, "a.txt"))}`,
  );
  assert.equal(outside.status, 403);

  const noName = await fetch(`${base}/api/upload`, {
    method: "POST",
    body: Buffer.from("x"),
  });
  assert.equal(noName.status, 400);

  // 超限：注入小上限验证流式计数与残留清理。
  const limited = await startApp(t, {
    dirs,
    env: { PATH: path.dirname(process.execPath) },
    platform: "linux",
    uploadLimitBytes: 4,
  });
  const tooBig = await fetch(`${limited.base}/api/upload`, {
    method: "POST",
    headers: { "x-filename": encodeURIComponent("big.bin") },
    body: Buffer.from("1234567890"),
  });
  assert.equal(tooBig.status, 413);
  const uploadsRoot = path.join(dirs.cache, "uploads");
  const leftovers = fs
    .readdirSync(uploadsRoot)
    .filter((entry) =>
      fs.readdirSync(path.join(uploadsRoot, entry)).includes("big.bin"),
    );
  assert.deepEqual(leftovers, []);
});

test("HTTP：静态服务、SPA 回退、穿越拒绝、dist 缺失提示页", async (t) => {
  const root = makeTempDir(t);
  const dirs = makeDirs(root);
  const distDir = path.join(root, "dist");
  fs.mkdirSync(path.join(distDir, "assets"), { recursive: true });
  fs.writeFileSync(path.join(distDir, "index.html"), "<h1>TwinLink</h1>");
  fs.writeFileSync(path.join(distDir, "assets", "app.js"), "console.log(1)");
  const { base } = await startApp(t, {
    dirs,
    distDir,
    env: { PATH: path.dirname(process.execPath) },
    platform: "linux",
  });

  assert.match(await (await fetch(`${base}/`)).text(), /TwinLink/);
  assert.match(await (await fetch(`${base}/assets/app.js`)).text(), /console/);
  // SPA 路由回退 index.html；不存在的静态文件 404。
  assert.match(await (await fetch(`${base}/files`)).text(), /TwinLink/);
  assert.equal((await fetch(`${base}/assets/nope.js`)).status, 404);
  const traversal = await rawRequest(base, { path: "/%2e%2e/server/index.mjs" });
  assert.equal(traversal.status, 404);
  assert.doesNotMatch(traversal.body, /createApp/);

  const noDist = await startApp(t, {
    dirs,
    distDir: path.join(root, "no-dist"),
    env: { PATH: path.dirname(process.execPath) },
    platform: "linux",
  });
  const friendly = await fetch(`${noDist.base}/`);
  assert.equal(friendly.status, 200);
  assert.match(await friendly.text(), /前端还没构建/);
  // dist 缺失时 API 仍可用。
  assert.equal((await fetch(`${noDist.base}/api/dirs`)).status, 200);
});

test("HTTP：未知接口 404、方法不对 405、非 JSON 体 415", async (t) => {
  const root = makeTempDir(t);
  const dirs = makeDirs(root);
  const { base } = await startApp(t, { dirs, env: { PATH: path.dirname(process.execPath) }, platform: "linux" });
  assert.equal((await fetch(`${base}/api/nope`)).status, 404);
  assert.equal((await fetch(`${base}/api/run`)).status, 405);
  const plain = await fetch(`${base}/api/run`, {
    method: "POST",
    headers: { "content-type": "text/plain" },
    body: "program=adb",
  });
  assert.equal(plain.status, 415);
});

test("HTTP：proxy 端点（Linux 注入）", async (t) => {
  const root = makeTempDir(t);
  const dirs = makeDirs(root);
  const { base } = await startApp(t, { dirs, env: { PATH: path.dirname(process.execPath) }, platform: "linux" });
  const proxy = await (await fetch(`${base}/api/proxy`)).json();
  assert.equal(proxy.enabled, false);
  assert.match(proxy.note, /Linux/);
  const bypass = await postJson(base, "/api/proxy/lan-bypass", {});
  assert.equal(bypass.status, 200);
  const body = await bypass.json();
  assert.equal(body.ok, false);
  assert.match(body.error, /Linux/);
});

/* ---------------- TUN 探针（只读，区分 TUN vs 本地网络权限） ---------------- */

const IFCONFIG_SAMPLE = [
  "lo0: flags=8049<UP,LOOPBACK,RUNNING,MULTICAST> mtu 16384",
  "\tinet 127.0.0.1 netmask 0xff000000",
  "en0: flags=8863<UP,BROADCAST,SMART,RUNNING,SIMPLEX,MULTICAST> mtu 1500",
  "\tinet 192.168.1.5 netmask 0xffffff00 broadcast 192.168.1.255",
  "utun3: flags=8051<UP,POINTOPOINT,RUNNING,MULTICAST> mtu 9000",
  "\tinet 198.18.0.1 --> 198.18.0.1 netmask 0xfffffffc",
].join("\n");

test("TUN 探针解析：ifconfig 网卡/掩码换算、探针目标、route get 出口", () => {
  const interfaces = parseIfconfig(IFCONFIG_SAMPLE);
  assert.deepEqual(
    interfaces.map((i) => [i.name, i.ipv4, i.netmask]),
    [
      ["lo0", "127.0.0.1", "255.0.0.0"],
      ["en0", "192.168.1.5", "255.255.255.0"],
      ["utun3", "198.18.0.1", "255.255.255.252"],
    ],
  );
  assert.equal(isTunInterfaceName("utun3"), true);
  assert.equal(isTunInterfaceName("ninja-tun"), true);
  assert.equal(isTunInterfaceName("en0"), false);
  assert.equal(lanProbeTarget(interfaces), "192.168.1.1");
  assert.equal(
    parseRouteGetInterface("   route to: 192.168.1.1\n  interface: utun3\n"),
    "utun3",
  );
  assert.equal(parseRouteGetInterface("no interface here"), null);
});

test("TUN 探针服务 macOS：假 exec 验证局域网路由走 utun = TUN 挡路信号", async () => {
  const exec = async (program, args) => {
    if (program === "/sbin/ifconfig") {
      return { code: 0, stdout: IFCONFIG_SAMPLE, stderr: "" };
    }
    if (program === "/sbin/route" && args[2] === "192.168.1.1") {
      return { code: 0, stdout: "  interface: utun3\n", stderr: "" };
    }
    if (program === "/sbin/route") {
      return { code: 0, stdout: "  interface: utun3\n", stderr: "" };
    }
    return { code: 1, stdout: "", stderr: "unexpected" };
  };
  const service = createProxyService({ platform: "darwin", exec });
  const probe = await service.getTunProbe();
  assert.deepEqual(probe.tunInterfaces, ["utun3"]);
  assert.equal(probe.lanRouteViaTun, true);
  assert.equal(probe.lanRouteInterface, "utun3");
  assert.equal(probe.defaultRouteViaTun, true);
});

test("TUN 探针服务：查不到返回 null 不编造；Windows 解析同前端", async () => {
  const failing = createProxyService({
    platform: "darwin",
    exec: async () => ({ code: 1, stdout: "", stderr: "boom" }),
  });
  assert.equal(await failing.getTunProbe(), null);
  const linux = createProxyService({ platform: "linux" });
  assert.equal(await linux.getTunProbe(), null);

  const probe = parseWindowsTunProbe(
    "      192.168.1.0    255.255.255.0         On-link      198.18.0.1    261\r\n",
    "Unknown adapter Clash TUN:\r\n   IPv4 Address. . . : 198.18.0.1\r\n",
  );
  assert.equal(probe.lanRouteViaTun, true);
  assert.deepEqual(probe.tunInterfaces, ["Clash TUN"]);
});

test("HTTP 第五批：空文件上传 400 不落 0 字节、file-size 限目录对账", async (t) => {
  const root = makeTempDir(t);
  const dirs = makeDirs(root);
  const { base } = await startApp(t, {
    dirs,
    env: { PATH: path.dirname(process.execPath) },
    platform: "linux",
  });

  const empty = await fetch(`${base}/api/upload`, {
    method: "POST",
    headers: { "x-filename": encodeURIComponent("空图.jpg") },
    body: Buffer.alloc(0),
  });
  assert.equal(empty.status, 400);
  assert.match((await empty.json()).error, /空文件（0 字节）/);
  const uploadsRoot = path.join(dirs.cache, "uploads");
  const leftovers = fs.existsSync(uploadsRoot)
    ? fs.readdirSync(uploadsRoot).filter((entry) =>
        fs.readdirSync(path.join(uploadsRoot, entry)).includes("空图.jpg"))
    : [];
  assert.deepEqual(leftovers, []);

  const upload = await fetch(`${base}/api/upload`, {
    method: "POST",
    headers: { "x-filename": encodeURIComponent("照片.jpg") },
    body: Buffer.from("1234567890"),
  });
  assert.equal(upload.status, 200);
  const { path: savedPath, size } = await upload.json();
  assert.equal(size, 10);

  const sized = await postJson(base, "/api/file-size", { path: savedPath });
  assert.equal(sized.status, 200);
  assert.deepEqual(await sized.json(), { size: 10 });

  const outside = await postJson(base, "/api/file-size", { path: "/etc/passwd" });
  assert.equal(outside.status, 400);

  const missing = await postJson(base, "/api/file-size", {
    path: path.join(dirs.cache, "uploads", "不存在.jpg"),
  });
  assert.equal(missing.status, 200);
  assert.deepEqual(await missing.json(), { size: null });
});
