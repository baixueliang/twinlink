#!/usr/bin/env node
/**
 * TwinLink 假 adb / scrcpy（单文件实现，零依赖，Node >= 18）。
 *
 * 同一个文件按启动方式决定扮演谁：
 *   - 可执行文件名含 scrcpy → scrcpy 模式；含 adb → adb 模式
 *     （install.mjs 把本文件复制成 bin/adb 与 bin/scrcpy，靠文件名分发）；
 *   - 直接 `node mock-adb.mjs ...` / `node mock-scrcpy.mjs ...` 时由薄包装
 *     设置环境变量 TWINLINK_MOCK_TOOL=adb|scrcpy；
 *   - 都没有时默认 adb。
 *
 * 场景切换（优先级从低到高）：
 *   1. 内置场景预设（见 SCENARIOS，默认 online）；
 *   2. 配置文件 TWINLINK_MOCK_CONFIG（JSON，每次调用现读，改文件即可
 *      在同一服务进程下模拟掉线→重连）或内联 TWINLINK_MOCK_CONFIG_JSON；
 *   3. 环境变量 TWINLINK_MOCK_SCENARIO（覆盖配置里的 scenario 字段）、
 *      TWINLINK_MOCK_DELAY_MS（覆盖 delayMs）。
 *
 * 调用记录：设 TWINLINK_MOCK_LOG=<文件> 后，每次调用往该文件追加一行 JSON
 * （{ts, tool, argv, scenario, pid, sub, serial}；scrcpy 另有 event:start/signal），
 * 测试据此断言命令拼接。记录在执行前落盘，超时被 kill 的调用也留痕。
 *
 * 状态文件：设 TWINLINK_MOCK_STATE=<文件> 后，devicesSequence/mdnsSequence
 * 按调用次数推进，connect/disconnect/pair 的结果会记进状态并反映到后续
 * devices 输出。没设状态文件时序列永远停在第一项、连接不留痕。
 *
 * 配置字段与场景清单见同目录 README.md。
 */
import fs from "node:fs";
import path from "node:path";

/* ---------------- 场景预设 ---------------- */

const WIFI_DEVICE = {
  serial: "192.168.1.10:37123",
  state: "device",
  model: "Demo_Phone",
  product: "demo",
};
const USB_DEVICE = {
  serial: "R5CX123ABC",
  state: "device",
  model: "Pixel_8",
  product: "panther",
};
const MDNS_ONLINE = [
  { name: "adb-mock123", type: "_adb-tls-pairing._tcp", address: "192.168.1.10:37123" },
  { name: "adb-mock123", type: "_adb-tls-connect._tcp", address: "192.168.1.10:40001" },
];

const BASE = {
  delayMs: 0,
  devices: [WIFI_DEVICE],
  mdns: MDNS_ONLINE,
  pair: { result: "success" },
  connect: { result: "success", failAddresses: [] },
  push: { result: "success" },
  pull: { result: "success" },
  install: { result: "success" },
  shell: { result: "success", battery: 86 },
  scrcpy: { result: "run" },
  strictSerial: true,
  stateful: true,
};

export const SCENARIOS = {
  online: {},
  "usb-online": { devices: [USB_DEVICE], mdns: [] },
  empty: { devices: [], mdns: [] },
  dropped: { devices: [], mdns: [] },
  unauthorized: {
    devices: [{ serial: "XYZ987", state: "unauthorized", model: "", product: "" }],
    mdns: [],
  },
  offline: {
    devices: [{ serial: "192.168.1.10:37123", state: "offline", model: "", product: "" }],
    mdns: [],
  },
  multi: {
    devices: [
      USB_DEVICE,
      WIFI_DEVICE,
      { serial: "XYZ987", state: "unauthorized", model: "", product: "" },
      { serial: "192.168.1.20:5555", state: "offline", model: "", product: "" },
    ],
  },
  timeout: { delayMs: 30_000 },
  garbled: { garbled: true },
  "daemon-fail": { daemonFail: true, devices: [], mdns: [] },
  "ip-changed": {
    devices: [],
    mdnsSequence: [
      [
        { name: "adb-mock123", type: "_adb-tls-pairing._tcp", address: "192.168.1.10:37123" },
        { name: "adb-mock123", type: "_adb-tls-connect._tcp", address: "192.168.1.10:40001" },
      ],
      [
        { name: "adb-mock123", type: "_adb-tls-connect._tcp", address: "192.168.1.99:40001" },
      ],
    ],
    connect: {
      result: "success",
      failAddresses: ["192.168.1.10:37123", "192.168.1.10:40001"],
    },
  },
  "pair-fail": { pair: { result: "fail" } },
  "connect-fail": { devices: [], connect: { result: "fail", failAddresses: [] } },
  "push-interrupt": { push: { result: "interrupt" } },
  "pull-interrupt": { pull: { result: "interrupt" } },
  "transfer-interrupt": {
    push: { result: "interrupt" },
    pull: { result: "interrupt" },
  },
  "install-fail": { install: { result: "fail" } },
  "shell-fail": { shell: { result: "fail", battery: 86 } },
  flaky: {
    devicesSequence: [
      [WIFI_DEVICE],
      [],
      [{ serial: "XYZ987", state: "unauthorized", model: "", product: "" }],
      [WIFI_DEVICE],
    ],
  },
  "huge-output": {
    overrides: { shell: { stdoutBytes: 17 * 1024 * 1024, code: 0 } },
  },
  "scrcpy-exit-immediately": {
    scrcpy: { result: "exit-immediately", exitCode: 1, delayMs: 10 },
  },
  "scrcpy-ignore-sigterm": { scrcpy: { result: "ignore-sigterm" } },
};

/* ---------------- 配置 / 状态 / 日志 ---------------- */

function mergeConfig(base, extra) {
  const out = { ...base, ...extra };
  for (const key of ["pair", "connect", "push", "pull", "install", "shell", "scrcpy"]) {
    out[key] = { ...(base[key] ?? {}), ...(extra[key] ?? {}) };
  }
  if (extra.overrides) out.overrides = { ...(base.overrides ?? {}), ...extra.overrides };
  return out;
}

function loadConfig(env) {
  let fileConfig = {};
  if (env.TWINLINK_MOCK_CONFIG) {
    try {
      fileConfig = JSON.parse(fs.readFileSync(env.TWINLINK_MOCK_CONFIG, "utf8"));
    } catch {
      fileConfig = {};
    }
  } else if (env.TWINLINK_MOCK_CONFIG_JSON) {
    try {
      fileConfig = JSON.parse(env.TWINLINK_MOCK_CONFIG_JSON);
    } catch {
      fileConfig = {};
    }
  }
  const scenarioName =
    env.TWINLINK_MOCK_SCENARIO || fileConfig.scenario || "online";
  const preset = SCENARIOS[scenarioName] ?? {};
  let config = mergeConfig(mergeConfig(BASE, preset), fileConfig);
  config.scenario = scenarioName;
  if (env.TWINLINK_MOCK_DELAY_MS !== undefined) {
    const delay = Number(env.TWINLINK_MOCK_DELAY_MS);
    if (Number.isFinite(delay) && delay >= 0) config.delayMs = delay;
  }
  return config;
}

function loadState(env) {
  const fallback = { counts: {}, connected: [], paired: [] };
  if (!env.TWINLINK_MOCK_STATE) return { state: fallback, save: () => {} };
  let state = fallback;
  try {
    state = { ...fallback, ...JSON.parse(fs.readFileSync(env.TWINLINK_MOCK_STATE, "utf8")) };
  } catch {
    /* 首次调用或状态损坏：从空状态开始 */
  }
  return {
    state,
    save() {
      try {
        fs.mkdirSync(path.dirname(env.TWINLINK_MOCK_STATE), { recursive: true });
        fs.writeFileSync(env.TWINLINK_MOCK_STATE, JSON.stringify(state));
      } catch {
        /* 状态写不进去不影响本次命令结果 */
      }
    },
  };
}

function logCall(env, entry) {
  if (!env.TWINLINK_MOCK_LOG) return;
  try {
    fs.mkdirSync(path.dirname(env.TWINLINK_MOCK_LOG), { recursive: true });
    fs.appendFileSync(
      env.TWINLINK_MOCK_LOG,
      `${JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, ...entry })}\n`,
    );
  } catch {
    /* 日志失败不影响命令本身 */
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function sequenceItem(sequence, index) {
  if (!Array.isArray(sequence) || sequence.length === 0) return null;
  return sequence[Math.min(index, sequence.length - 1)];
}

/** 当前设备列表：序列优先，其次静态列表，最后并入状态里 connect 成功的。 */
function currentDevices(config, state, countIndex) {
  const fromSequence = sequenceItem(config.devicesSequence, countIndex);
  let devices = fromSequence ?? config.devices ?? [];
  devices = devices.map((d) => ({ ...d }));
  if (config.stateful) {
    for (const serial of state.connected) {
      if (!devices.some((d) => d.serial === serial)) {
        devices.push({ serial, state: "device", model: "Demo_Phone", product: "demo" });
      }
    }
  }
  return devices;
}

/* ---------------- adb ---------------- */

function parseGlobalArgs(args) {
  const withValue = new Set(["-s", "-H", "-P", "-t", "-L"]);
  const flags = new Set(["-e", "-d", "-a"]);
  let serial = null;
  let i = 0;
  while (i < args.length) {
    const token = args[i];
    if (withValue.has(token)) {
      if (token === "-s") serial = args[i + 1] ?? null;
      i += 2;
      continue;
    }
    if (flags.has(token)) {
      i += 1;
      continue;
    }
    break;
  }
  return { serial, sub: args[i] ?? "", rest: args.slice(i + 1) };
}

function out(text) {
  process.stdout.write(text);
}
function errOut(text) {
  process.stderr.write(text);
}

const GARBLED = Buffer.from([
  0xff, 0xfe, 0x00, 0x01, 0x1b, 0x5b, 0x33, 0x31, 0x6d, 0x80, 0x81, 0xc3, 0x28,
]);

function devicesOutput(config, state, countIndex, longFormat) {
  if (config.garbled) {
    process.stdout.write(GARBLED);
    out("List of devices att\x07ached\n???\t???\n192.168.1.10:37123\tdev");
    process.stdout.write(GARBLED);
    out("\n");
    return 0;
  }
  if (config.daemonFail) {
    errOut(
      "* daemon not running; starting now at tcp:5037\n" +
        "error: cannot connect to daemon at tcp:5037: Connection refused\n",
    );
    return 1;
  }
  const devices = currentDevices(config, state, countIndex);
  let text = "List of devices attached\n";
  devices.forEach((device, index) => {
    text += `${device.serial}\t${device.state}`;
    if (longFormat) {
      if (device.state === "device") {
        text += ` product:${device.product || "demo"} model:${device.model || "Demo_Phone"} device:${device.product || "demo"}`;
      }
      text += ` transport_id:${index + 1}`;
    }
    text += "\n";
  });
  out(`${text}\n`);
  return 0;
}

function mdnsOutput(config, countIndex) {
  const services = sequenceItem(config.mdnsSequence, countIndex) ?? config.mdns ?? [];
  let text = "List of discovered mdns services\n";
  for (const service of services) {
    text += `${service.name}\t${service.type}\t${service.address}\n`;
  }
  out(text);
  return 0;
}

const PACKAGES_THIRD = [
  "com.tencent.mm",
  "com.xingin.xhs",
  "com.example.demo",
];
const PACKAGES_ALL = [...PACKAGES_THIRD, "com.android.settings", "com.android.chrome"];

function shellOutput(config, rest) {
  if (config.garbled) {
    process.stdout.write(GARBLED);
    out("\x00\x02garbage-shell-output\x1b[0m\n");
    process.stdout.write(GARBLED);
    out("\n");
    return 0;
  }
  if (config.shell.result === "fail") {
    errOut("error: device offline\n");
    return 1;
  }
  const joined = rest.join(" ");
  if (joined === "dumpsys battery") {
    out(
      "Current Battery Service state:\n" +
        "  AC powered: false\n  USB powered: true\n" +
        `  level: ${config.shell.battery}\n  scale: 100\n  status: 2\n`,
    );
    return 0;
  }
  if (rest[0] === "df") {
    out(
      "Filesystem       1K-blocks     Used Available Use% Mounted on\n" +
        "/dev/fuse        120000000 45000000  75000000  38% /storage/emulated\n",
    );
    return 0;
  }
  if (joined.startsWith("pm list packages")) {
    const pkgs = rest.includes("-3") ? PACKAGES_THIRD : PACKAGES_ALL;
    out(`${pkgs.map((pkg) => `package:${pkg}`).join("\n")}\n`);
    return 0;
  }
  if (joined.includes("stat -c")) {
    const dirMatch = /'([^']+)'\/\*|(\/sdcard\/\S+?)\/\*/.exec(joined);
    const dir = dirMatch?.[1] ?? dirMatch?.[2] ?? "/sdcard/Download";
    out(
      `directory|1700000000|4096|${dir}/子 文件夹\n` +
        `regular file|1700001000|12345|${dir}/报告 final.pdf\n` +
        `regular file|1700002000|204800|${dir}/IMG_0001.jpg\n`,
    );
    return 0;
  }
  if (rest[0] === "ls") {
    const dir = rest[rest.length - 1] ?? "";
    if (dir.includes("NoSuch")) {
      errOut(`ls: ${dir}: No such file or directory\n`);
      return 1;
    }
    out("子 文件夹\n报告 final.pdf\nIMG_0001.jpg\n");
    return 0;
  }
  if (rest[0] === "monkey") {
    const pkg = rest[rest.indexOf("-p") + 1] ?? "";
    if (pkg.includes("missing")) {
      out("** No activities found to run, monkey aborted.\n");
    } else {
      out("Events injected: 1\n## Network stats: elapsed time=42ms\n");
    }
    return 0;
  }
  if (joined === "settings get system user_rotation") {
    out("0\n");
    return 0;
  }
  if (rest[0] === "am" && rest[1] === "start") {
    out("Starting: Intent { act=android.intent.action.VIEW }\n");
    return 0;
  }
  if (rest[0] === "echo") {
    out(`${rest.slice(1).join(" ")}\n`);
    return 0;
  }
  // input keyevent / rm / mv / mkdir / cmd vibrator / screencap 等：静默成功。
  return 0;
}

function positionals(rest) {
  const result = [];
  let afterDashDash = false;
  for (const token of rest) {
    if (!afterDashDash && token === "--") {
      afterDashDash = true;
      continue;
    }
    if (!afterDashDash && token.startsWith("-") && token !== "-") continue;
    result.push(token);
  }
  return result;
}

async function runAdb(args, config, env) {
  const { serial, sub, rest } = parseGlobalArgs(args);
  const { state, save } = loadState(env);
  logCall(env, { tool: "adb", argv: args, scenario: config.scenario, sub, serial });

  const override = config.overrides?.[sub];
  const delayMs = (config.delayMs || 0) + (override?.delayMs || 0);
  if (delayMs > 0) await sleep(delayMs);
  if (override) {
    if (override.stdoutBytes) {
      process.stdout.write(Buffer.alloc(override.stdoutBytes, "x"));
    } else if (override.stdout) {
      out(override.stdout);
    }
    if (override.stderr) errOut(override.stderr);
    return override.code ?? 0;
  }

  // 序列推进：本次调用用当前计数，之后 +1 并落盘。
  const countIndex = state.counts[sub] ?? 0;
  state.counts[sub] = countIndex + 1;

  let code = 0;
  switch (sub) {
    case "version":
    case "--version":
      out(
        "Android Debug Bridge version 1.0.41\n" +
          "Version 35.0.2-12147458\nInstalled as /mock/adb\n",
      );
      break;
    case "devices":
      code = devicesOutput(config, state, countIndex, rest.includes("-l"));
      break;
    case "mdns":
      code = mdnsOutput(config, countIndex);
      break;
    case "pair": {
      const [address = "", pairCode = ""] = rest;
      const expected = config.pair.expectedCode;
      const ok =
        config.pair.result === "success" &&
        (!expected || pairCode === expected);
      if (config.pair.delayMs) await sleep(config.pair.delayMs);
      if (ok) {
        if (!state.paired.includes(address)) state.paired.push(address);
        out(config.pair.stdout ?? `Successfully paired to ${address} [guid=adb-mock123]\n`);
        code = config.pair.code ?? 0;
      } else {
        out(config.pair.stdout ?? "Failed: Unable to start pairing client.\n");
        if (config.pair.stderr) errOut(config.pair.stderr);
        code = config.pair.code ?? 1;
      }
      break;
    }
    case "connect": {
      const [address = ""] = rest;
      const fail =
        config.connect.result === "fail" ||
        (config.connect.failAddresses ?? []).includes(address);
      if (config.connect.delayMs) await sleep(config.connect.delayMs);
      if (fail) {
        // 真 adb connect 失败时退出码历史上也是 0，前端靠文案判断，mock 照此。
        out(
          config.connect.stdout ??
            `failed to connect to ${address}: Connection refused\n`,
        );
        code = config.connect.code ?? 0;
      } else if (state.connected.includes(address)) {
        out(`already connected to ${address}\n`);
        code = 0;
      } else {
        state.connected.push(address);
        out(config.connect.stdout ?? `connected to ${address}\n`);
        code = config.connect.code ?? 0;
      }
      break;
    }
    case "disconnect": {
      const [address] = rest;
      if (!address) {
        state.connected = [];
        out("disconnected everything\n");
      } else if (state.connected.includes(address)) {
        state.connected = state.connected.filter((s) => s !== address);
        out(`disconnected ${address}\n`);
      } else {
        errOut(`error: no such device '${address}'\n`);
        code = 1;
      }
      break;
    }
    case "kill-server":
      break;
    case "start-server":
      errOut("* daemon started successfully\n");
      break;
    case "shell":
    case "push":
    case "pull":
    case "install":
    case "install-multiple": {
      // 带 -s 时先按设备状态把关，复刻真 adb 的报错形态。
      if (serial && config.strictSerial && !config.garbled) {
        const devices = currentDevices(config, state, state.counts.devices ?? 0);
        const device = devices.find((d) => d.serial === serial);
        if (!device) {
          errOut(`error: device '${serial}' not found\n`);
          save();
          return 1;
        }
        if (device.state === "unauthorized") {
          errOut(
            "error: device unauthorized.\n" +
              "This adb server's $ADB_VENDOR_KEYS is not set\n" +
              "Try 'adb kill-server' if that seems wrong.\n" +
              "Otherwise check for a confirmation dialog on your device.\n",
          );
          save();
          return 1;
        }
        if (device.state === "offline") {
          errOut("error: device offline\n");
          save();
          return 1;
        }
      }
      if (sub === "shell") {
        code = shellOutput(config, rest);
      } else if (sub === "push") {
        const pos = positionals(rest);
        const local = pos[0] ?? "";
        const dest = pos[pos.length - 1] ?? "";
        if (local && !fs.existsSync(local)) {
          errOut(`adb: error: cannot stat '${local}': No such file or directory\n`);
          code = 1;
        } else if (config.push.result === "interrupt") {
          out(`[ 42%] ${dest}${path.basename(local)}\n`);
          if (config.push.delayMs) await sleep(config.push.delayMs);
          errOut(
            `adb: error: failed to copy '${local}' to '${dest}': Broken pipe\n`,
          );
          code = config.push.code ?? 1;
        } else {
          const size = local && fs.existsSync(local) ? fs.statSync(local).size : 0;
          out(
            `${local}: 1 file pushed, 0 skipped. 12.3 MB/s (${size} bytes in 0.001s)\n`,
          );
          code = 0;
        }
      } else if (sub === "pull") {
        const pos = positionals(rest);
        const remote = pos[0] ?? "";
        const dest = pos[1] ?? "";
        const destIsDir =
          dest.endsWith("/") || dest.endsWith("\\") ||
          (dest && fs.existsSync(dest) && fs.statSync(dest).isDirectory());
        const target = destIsDir
          ? path.join(dest, path.posix.basename(remote))
          : dest;
        try {
          if (config.pull.result === "interrupt") {
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.writeFileSync(target, "partial-");
            out(`[ 42%] ${remote}\n`);
            if (config.pull.delayMs) await sleep(config.pull.delayMs);
            errOut(
              `adb: error: failed to copy '${remote}' to '${target}': Broken pipe\n`,
            );
            code = config.pull.code ?? 1;
          } else {
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.writeFileSync(target, `mock-pull:${remote}\n`);
            out(`${remote}: 1 file pulled, 0 skipped. 12.3 MB/s (128 bytes in 0.001s)\n`);
            code = 0;
          }
        } catch (error) {
          errOut(`adb: error: cannot create '${target}': ${error.message}\n`);
          code = 1;
        }
      } else {
        // install / install-multiple
        const pos = positionals(rest);
        const apk = pos[0] ?? "";
        if (apk && !fs.existsSync(apk)) {
          errOut(`adb: failed to stat ${apk}: No such file or directory\n`);
          code = 1;
        } else if (config.install.result === "fail") {
          out(
            "Performing Streamed Install\n" +
              "Failure [INSTALL_FAILED_VERSION_DOWNGRADE]\n",
          );
          code = config.install.code ?? 1;
        } else {
          out("Performing Streamed Install\nSuccess\n");
          code = 0;
        }
      }
      break;
    }
    case "":
      errOut("Android Debug Bridge version 1.0.41\n");
      code = 1;
      break;
    default:
      errOut(`adb: unknown command ${sub}\n`);
      code = 1;
      break;
  }
  save();
  return code;
}

/* ---------------- scrcpy ---------------- */

async function runScrcpy(args, config, env) {
  logCall(env, {
    tool: "scrcpy",
    argv: args,
    scenario: config.scenario,
    event: "start",
    adbEnv: env.ADB ?? null,
  });
  if (args.includes("--version") || args.includes("-v")) {
    out("scrcpy 3.3.1 <https://github.com/Genymobile/scrcpy>\n");
    return 0;
  }
  const scrcpy = config.scrcpy;
  const recordIndex = args.findIndex((a) => a === "--record" || a === "-r");
  const recordPath =
    recordIndex >= 0
      ? args[recordIndex + 1]
      : args.find((a) => a.startsWith("--record="))?.slice("--record=".length);

  if (scrcpy.result === "exit-immediately") {
    if (scrcpy.delayMs) await sleep(scrcpy.delayMs);
    errOut(
      scrcpy.stderr ??
        "ERROR: Could not find any ADB device\nERROR: Server connection failed\n",
    );
    return scrcpy.exitCode ?? 1;
  }

  errOut(
    "INFO: scrcpy 3.3.1 <https://github.com/Genymobile/scrcpy>\n" +
      "INFO: ADB device found: (mock) Demo_Phone\n",
  );
  if (recordPath) {
    try {
      fs.mkdirSync(path.dirname(recordPath), { recursive: true });
      fs.writeFileSync(recordPath, "mock-record-start\n");
    } catch {
      /* 录屏路径不可写时真 scrcpy 会报错退出，这里保持简单 */
    }
  }

  return new Promise((resolve) => {
    const ignoreSignals = scrcpy.result === "ignore-sigterm";
    const onSignal = (signal) => {
      logCall(env, {
        tool: "scrcpy",
        argv: args,
        scenario: config.scenario,
        event: "signal",
        signal,
      });
      if (ignoreSignals) return;
      if (recordPath) {
        try {
          fs.appendFileSync(recordPath, "mock-record-finalized\n");
        } catch {
          /* 同上 */
        }
      }
      resolve(0);
    };
    process.on("SIGTERM", () => onSignal("SIGTERM"));
    process.on("SIGINT", () => onSignal("SIGINT"));
    // 长驻：等信号。unref 不行，否则进程会自己退出。
    setInterval(() => {}, 60_000);
  });
}

/* ---------------- 入口 ---------------- */

function detectTool(env) {
  if (env.TWINLINK_MOCK_TOOL === "scrcpy" || env.TWINLINK_MOCK_TOOL === "adb") {
    return env.TWINLINK_MOCK_TOOL;
  }
  const base = path.basename(process.argv[1] ?? "").toLowerCase();
  if (base.includes("scrcpy")) return "scrcpy";
  return "adb";
}

// 被 import 时（例如测试读 SCENARIOS 清单）不执行；作为 adb/scrcpy 或
// mock-*.mjs 包装启动时才跑。
const ENTRY_NAMES = new Set([
  "adb",
  "adb.exe",
  "scrcpy",
  "scrcpy.exe",
  "mock-tool.mjs",
  "mock-adb.mjs",
  "mock-scrcpy.mjs",
]);
if (ENTRY_NAMES.has(path.basename(process.argv[1] ?? "").toLowerCase())) {
  const env = process.env;
  const config = loadConfig(env);
  const tool = detectTool(env);
  const args = process.argv.slice(2);
  const exitCode =
    tool === "scrcpy"
      ? await runScrcpy(args, config, env)
      : await runAdb(args, config, env);
  // stdout/stderr 是管道时写入是异步的，直接 process.exit 会截断大输出
  // （huge-output 场景实测 17MB 只剩 64KB），退出前等排空。
  const drain = (stream) =>
    new Promise((resolve) => stream.write("", resolve));
  await Promise.all([drain(process.stdout), drain(process.stderr)]);
  process.exit(exitCode);
}
