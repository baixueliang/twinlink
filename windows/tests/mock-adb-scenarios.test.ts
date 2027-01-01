/**
 * 假 adb 场景 × 前端纯逻辑集成测试（Windows / Web 两端共用同一份）。
 *
 * 用仓库根 tests/mock-adb 的可配置假工具产生真实形态的 adb 输出，
 * 喂给 src/lib 的解析器与连接状态机，覆盖在线、掉线、unauthorized、
 * offline、多设备、超时、乱码、IP 变化、pair/connect 成败、
 * push/pull 中断、scrcpy 立即退出等场景；断言不崩溃、中文提示可读、
 * 异常后状态回到可重连。app.ts 本身绑 DOM 不可直接导入，
 * pollDevice 的判定逻辑在 applyPoll 里等价复刻（与 app.ts 同步维护）。
 *
 * 假工具用 `node mock-adb.mjs` 调用，Windows 上也能跑（不需要 .exe）。
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  adbConnectArgs,
  adbDevicesArgs,
  adbMdnsArgs,
  adbPairArgs,
  connectSucceeded,
  deleteArgs,
  installArgs,
  keyeventArgs,
  launchAppArgs,
  mkdirArgs,
  openLinkArgs,
  pairSucceeded,
  parseBatteryLevel,
  parseDevices,
  parseDf,
  parseMdnsServices,
  parsePackages,
  parseStatOutput,
  pullArgs,
  pushArgs,
  renameArgs,
  shellArgs,
  statScript,
  validateHostPort,
} from "../src/lib/adb";
import {
  connReducer,
  connStatusText,
  INITIAL_CONN_STATE,
  type ConnState,
} from "../src/lib/connection";
import { buildScrcpyArgs, recordFileName } from "../src/lib/mirror";
import type { MirrorSettings } from "../src/lib/types";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MOCK_ADB = path.join(HERE, "..", "..", "tests", "mock-adb", "mock-adb.mjs");
const MOCK_SCRCPY = path.join(HERE, "..", "..", "tests", "mock-adb", "mock-scrcpy.mjs");
const SERIAL = "192.168.1.10:37123";
const CHINESE = /[\u4e00-\u9fff]/;

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "twinlink-front-mock-"));
afterAll(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

interface MockResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runMock(
  script: string,
  args: string[],
  env: Record<string, string> = {},
  timeoutMs = 15_000,
): Promise<MockResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => outChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => errChunks.push(chunk));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`命令超时（${Math.round(timeoutMs / 1000)} 秒）：adb ${args.join(" ")}`));
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        code: code ?? -1,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      });
    });
  });
}

const adb = (
  args: string[],
  env: Record<string, string> = {},
  timeoutMs?: number,
): Promise<MockResult> => runMock(MOCK_ADB, args, env, timeoutMs);
const scenario = (name: string, extra: Record<string, string> = {}) => ({
  TWINLINK_MOCK_SCENARIO: name,
  ...extra,
});
const configJson = (config: unknown) => ({
  TWINLINK_MOCK_CONFIG_JSON: JSON.stringify(config),
});

/**
 * 等价复刻 app.ts pollDevice 的判定：找到 device 状态的设备即 CONNECTED；
 * 找不到且之前连着则 DISCONNECTED；找不到且有 unauthorized 则 UNAUTHORIZED。
 */
function applyPoll(
  state: ConnState,
  hadDevice: boolean,
  devicesStdout: string,
): { state: ConnState; deviceSerial: string | null } {
  const devices = parseDevices(devicesStdout);
  const found = devices.find((d) => d.state === "device");
  if (found) {
    return {
      state: connReducer(state, {
        type: "CONNECTED",
        serial: found.serial,
        model: found.model,
      }),
      deviceSerial: found.serial,
    };
  }
  if (hadDevice) {
    return { state: connReducer(state, { type: "DISCONNECTED" }), deviceSerial: null };
  }
  if (devices.some((d) => d.state === "unauthorized")) {
    return { state: connReducer(state, { type: "UNAUTHORIZED" }), deviceSerial: null };
  }
  return { state, deviceSerial: null };
}

describe("假 adb 场景：连接状态", () => {
  it("online：解析设备并进入 connected，中文提示带型号", async () => {
    const { stdout, code } = await adb(adbDevicesArgs(), scenario("online"));
    expect(code).toBe(0);
    const { state, deviceSerial } = applyPoll(INITIAL_CONN_STATE, false, stdout);
    expect(deviceSerial).toBe(SERIAL);
    expect(state.status).toBe("connected");
    expect(connStatusText(state)).toContain("已连接");
    expect(connStatusText(state)).toContain("Demo Phone");

    const battery = await adb(shellArgs(SERIAL, "dumpsys", "battery"), scenario("online"));
    expect(parseBatteryLevel(battery.stdout)).toBe(86);
    const df = await adb(shellArgs(SERIAL, "df", "-k", "/sdcard"), scenario("online"));
    expect(parseDf(df.stdout)?.totalGB).toBeCloseTo(114.44, 1);
  }, 20_000);

  it("掉线：connected → idle（保留 mode），可重新 START 重连", async () => {
    const online = await adb(adbDevicesArgs(), scenario("online"));
    let { state } = applyPoll(
      connReducer(INITIAL_CONN_STATE, { type: "START", mode: "wifi" }),
      false,
      online.stdout,
    );
    expect(state.status).toBe("connected");

    const dropped = await adb(adbDevicesArgs(), scenario("dropped"));
    ({ state } = applyPoll(state, true, dropped.stdout));
    expect(state).toMatchObject({ status: "idle", serial: null, mode: "wifi" });
    expect(connStatusText(state)).toMatch(CHINESE);

    state = connReducer(state, { type: "START", mode: "wifi" });
    expect(state.status).toBe("discovering");
    const back = await adb(adbDevicesArgs(), scenario("online"));
    ({ state } = applyPoll(state, false, back.stdout));
    expect(state.status).toBe("connected");
  }, 20_000);

  it("unauthorized：中文授权提示，授权后恢复 connected", async () => {
    const unauth = await adb(adbDevicesArgs(), scenario("unauthorized"));
    let { state } = applyPoll(INITIAL_CONN_STATE, false, unauth.stdout);
    expect(state.status).toBe("unauthorized");
    expect(connStatusText(state)).toContain("允许 USB 调试");

    const shell = await adb(
      shellArgs("XYZ987", "dumpsys", "battery"),
      scenario("unauthorized"),
    );
    expect(shell.code).toBe(1);
    expect(shell.stderr).toContain("device unauthorized");
    expect(parseBatteryLevel(shell.stdout)).toBeNull();

    const online = await adb(adbDevicesArgs(), scenario("usb-online"));
    ({ state } = applyPoll(state, false, online.stdout));
    expect(state).toMatchObject({ status: "connected", serial: "R5CX123ABC" });
  }, 20_000);

  it("offline：解析为 offline；已连接时掉线回 idle，未连接时不误报 unauthorized", async () => {
    const offline = await adb(adbDevicesArgs(), scenario("offline"));
    expect(parseDevices(offline.stdout)).toEqual([
      { serial: SERIAL, model: "", state: "offline" },
    ]);

    const connected = connReducer(INITIAL_CONN_STATE, {
      type: "CONNECTED",
      serial: SERIAL,
      model: "Demo Phone",
    });
    const afterDrop = applyPoll(connected, true, offline.stdout);
    expect(afterDrop.state.status).toBe("idle");
    expect(connStatusText(afterDrop.state)).toMatch(CHINESE);

    const fromIdle = applyPoll(INITIAL_CONN_STATE, false, offline.stdout);
    expect(fromIdle.state.status).toBe("idle");
    expect(fromIdle.deviceSerial).toBeNull();
  }, 20_000);

  it("多设备：四种状态都解析，轮询选第一台 device、忽略 unauthorized", async () => {
    const { stdout } = await adb(adbDevicesArgs(), scenario("multi"));
    const devices = parseDevices(stdout);
    expect(devices.map((d) => d.state)).toEqual([
      "device",
      "device",
      "unauthorized",
      "offline",
    ]);
    const { state, deviceSerial } = applyPoll(INITIAL_CONN_STATE, false, stdout);
    expect(deviceSerial).toBe("R5CX123ABC");
    expect(state.status).toBe("connected");
  }, 20_000);

  it("flaky 序列：在线→空→unauthorized→在线，状态机全程可恢复", async () => {
    const env = scenario("flaky", {
      TWINLINK_MOCK_STATE: path.join(tmpRoot, "flaky-state.json"),
    });
    let state = INITIAL_CONN_STATE;
    let hadDevice = false;
    const statuses: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const { stdout } = await adb(adbDevicesArgs(), env);
      ({ state } = applyPoll(state, hadDevice, stdout));
      hadDevice = state.status === "connected";
      statuses.push(state.status);
    }
    expect(statuses).toEqual(["connected", "idle", "unauthorized", "connected"]);
  }, 20_000);
});

describe("假 adb 场景：异常输出与超时", () => {
  it("乱码输出：所有解析器不崩溃、返回空/ null", async () => {
    const devices = await adb(adbDevicesArgs(), scenario("garbled"));
    expect(devices.stdout).toContain("\uFFFD");
    expect(parseDevices(devices.stdout)).toEqual([]);

    const shell = await adb(
      shellArgs(SERIAL, "dumpsys", "battery"),
      scenario("garbled"),
    );
    expect(parseBatteryLevel(shell.stdout)).toBeNull();
    expect(parseDf(shell.stdout)).toBeNull();
    expect(parsePackages(shell.stdout)).toEqual([]);
    expect(parseStatOutput(shell.stdout, "basename")).toEqual([]);
    expect(parseMdnsServices(shell.stdout)).toEqual([]);
  }, 20_000);

  it("daemon 失败：退出码 1、解析为空，FAIL 中文提示后可重试", async () => {
    const { stdout, stderr, code } = await adb(
      adbDevicesArgs(),
      scenario("daemon-fail"),
    );
    expect(code).toBe(1);
    expect(stderr).toContain("cannot connect to daemon");
    expect(parseDevices(stdout)).toEqual([]);

    let state = connReducer(
      connReducer(INITIAL_CONN_STATE, { type: "START", mode: "usb" }),
      { type: "FAIL", message: "连接失败：adb 服务起不来，重启 TwinLink 再试。" },
    );
    expect(state.status).toBe("error");
    expect(connStatusText(state)).toMatch(CHINESE);
    state = connReducer(state, { type: "START", mode: "usb" });
    expect(state.status).toBe("discovering");
  }, 20_000);

  it("命令超时：抛中文超时错误，状态 error 后可重试且下一次成功", async () => {
    await expect(
      adb(adbDevicesArgs(), configJson({ scenario: "timeout", delayMs: 5_000 }), 300),
    ).rejects.toThrow(/命令超时/);

    let state = connReducer(
      connReducer(INITIAL_CONN_STATE, { type: "START", mode: "wifi" }),
      { type: "FAIL", message: "命令超时：手机没响应，确认无线调试还开着再重试。" },
    );
    expect(connStatusText(state)).toContain("超时");
    state = connReducer(state, { type: "START", mode: "wifi" });
    expect(state.status).toBe("discovering");

    const ok = await adb(adbDevicesArgs(), scenario("online"));
    expect(parseDevices(ok.stdout)).toHaveLength(1);
  }, 20_000);
});

describe("假 adb 场景：配对与连接", () => {
  it("pair 成功/失败/配对码不对，失败提示中文且可重试", async () => {
    const ok = await adb(adbPairArgs("192.168.1.10:37123", "123456"), scenario("online"));
    expect(pairSucceeded(ok.stdout)).toBe(true);

    const fail = await adb(
      adbPairArgs("192.168.1.10:37123", "123456"),
      scenario("pair-fail"),
    );
    expect(pairSucceeded(fail.stdout)).toBe(false);
    // app.ts 的失败文案形态：中文前缀 + adb 原文。
    const message = `配对失败：${(fail.stdout + fail.stderr).trim()}`;
    expect(message).toMatch(/^配对失败：/);
    let state = connReducer(
      connReducer(INITIAL_CONN_STATE, { type: "START", mode: "code" }),
      { type: "FAIL", message },
    );
    expect(state.status).toBe("error");
    state = connReducer(state, { type: "START", mode: "code" });
    state = connReducer(state, { type: "PAIRING" });
    expect(state.status).toBe("pairing");

    const wrongCode = await adb(
      adbPairArgs("192.168.1.10:37123", "000000"),
      configJson({ scenario: "online", pair: { expectedCode: "123456" } }),
    );
    expect(pairSucceeded(wrongCode.stdout)).toBe(false);
  }, 20_000);

  it("IP 变化：mdns 旧地址 connect 被拒，新地址连上", async () => {
    const env = scenario("ip-changed", {
      TWINLINK_MOCK_STATE: path.join(tmpRoot, "ip-state.json"),
    });
    const firstMdns = parseMdnsServices((await adb(adbMdnsArgs(), env)).stdout);
    const oldConnect = firstMdns.find((s) => s.type.includes("connect"));
    expect(oldConnect?.address).toBe("192.168.1.10:40001");
    const refused = await adb(adbConnectArgs(oldConnect?.address ?? ""), env);
    expect(connectSucceeded(refused.stdout)).toBe(false);

    const secondMdns = parseMdnsServices((await adb(adbMdnsArgs(), env)).stdout);
    const newConnect = secondMdns.find((s) => s.type.includes("connect"));
    expect(newConnect?.address).toBe("192.168.1.99:40001");
    const connected = await adb(adbConnectArgs(newConnect?.address ?? ""), env);
    expect(connectSucceeded(connected.stdout)).toBe(true);

    const devices = parseDevices((await adb(adbDevicesArgs(), env)).stdout);
    expect(devices.map((d) => d.serial)).toContain("192.168.1.99:40001");
  }, 20_000);

  it("回归：connectSucceeded 不把 disconnected / not connected 误判为成功", () => {
    expect(connectSucceeded("connected to 192.168.1.10:40001")).toBe(true);
    expect(connectSucceeded("already connected to 192.168.1.10:40001")).toBe(true);
    expect(connectSucceeded("disconnected to 192.168.1.10:40001")).toBe(false);
    expect(connectSucceeded("not connected to 192.168.1.10:40001")).toBe(false);
    expect(
      connectSucceeded(
        "cannot connect to 192.168.1.10:40001: 由于目标计算机积极拒绝，无法连接。(10061)",
      ),
    ).toBe(false);
    expect(connectSucceeded("failed to connect to '192.168.1.10:40001': Connection refused")).toBe(false);
    expect(connectSucceeded("")).toBe(false);
  });

  it("回归：validateHostPort 拒绝含空格的 host，放行 IPv6 括号地址", () => {
    expect(validateHostPort("192.168.1.10:37123")).toBeNull();
    expect(validateHostPort("[fe80::1]:37123")).toBeNull();
    expect(validateHostPort("192.168.1.10 :37123")).not.toBeNull();
    expect(validateHostPort("a b:5555")).not.toBeNull();
    expect(validateHostPort("192.168.1.10: 5555")).not.toBeNull();
    expect(validateHostPort(":5555")).not.toBeNull();
    expect(validateHostPort("192.168.1.10:65536")).not.toBeNull();
    expect(validateHostPort("192.168.1.10:65535")).toBeNull();
  });
});

describe("假 adb 场景：文件传输与命令拼接", () => {
  it("push/pull 中断退出码非零，重试成功；调用记录与拼接函数一致", async () => {
    const logPath = path.join(tmpRoot, "transfer-log.jsonl");
    const local = path.join(tmpRoot, "报告 final.pdf");
    fs.writeFileSync(local, "hello");
    const push = pushArgs(SERIAL, local, "/sdcard/Download");

    const broken = await adb(push, scenario("push-interrupt", {
      TWINLINK_MOCK_LOG: logPath,
    }));
    expect(broken.code).toBe(1);
    expect(broken.stderr).toContain("Broken pipe");

    const ok = await adb(push, scenario("online", { TWINLINK_MOCK_LOG: logPath }));
    expect(ok.code).toBe(0);

    const pull = pullArgs(SERIAL, "/sdcard/Download/big.bin", `${tmpRoot}${path.sep}`);
    const pullBroken = await adb(pull, scenario("pull-interrupt", {
      TWINLINK_MOCK_LOG: logPath,
    }));
    expect(pullBroken.code).toBe(1);
    expect(fs.readFileSync(path.join(tmpRoot, "big.bin"), "utf8")).toBe("partial-");
    const pullOk = await adb(pull, scenario("online", { TWINLINK_MOCK_LOG: logPath }));
    expect(pullOk.code).toBe(0);
    expect(fs.readFileSync(path.join(tmpRoot, "big.bin"), "utf8")).toContain("mock-pull:");

    const argvList = fs
      .readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as { argv: string[] }).argv);
    expect(argvList).toEqual([push, push, pull, pull]);
  }, 20_000);

  it("install 失败/成功判定（退出码 + Success 文案）", async () => {
    const apk = path.join(tmpRoot, "app.apk");
    fs.writeFileSync(apk, "apk");
    const fail = await adb(installArgs(SERIAL, apk), scenario("install-fail"));
    expect(fail.code === 0 && fail.stdout.includes("Success")).toBe(false);
    const ok = await adb(installArgs(SERIAL, apk), scenario("online"));
    expect(ok.code === 0 && ok.stdout.includes("Success")).toBe(true);
  }, 20_000);

  it("命令拼接原样到达假 adb（含空格/中文/单引号路径）", async () => {
    const logPath = path.join(tmpRoot, "args-log.jsonl");
    const env = scenario("online", { TWINLINK_MOCK_LOG: logPath });
    const commands = [
      keyeventArgs(SERIAL, 4),
      launchAppArgs(SERIAL, "com.tencent.mm"),
      deleteArgs(SERIAL, "/sdcard/Download/it's a file.txt"),
      renameArgs(SERIAL, "/sdcard/Download/旧 名.txt", "/sdcard/Download/新名.txt"),
      mkdirArgs(SERIAL, "/sdcard/Download/新 文件夹"),
      openLinkArgs(SERIAL, "https://example.com/?a=1&b=2"),
      shellArgs(SERIAL, statScript("/sdcard/Download")),
    ];
    for (const args of commands) {
      const result = await adb(args, env);
      expect(result.code).toBe(0);
    }
    const argvList = fs
      .readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as { argv: string[] }).argv);
    expect(argvList).toEqual(commands);
  }, 30_000);

  it("stat 输出解析：目录/中文空格文件名", async () => {
    const { stdout } = await adb(
      shellArgs(SERIAL, statScript("/sdcard/Download")),
      scenario("online"),
    );
    const entries = parseStatOutput(stdout, "basename");
    expect(entries).toHaveLength(3);
    expect(entries[0]).toMatchObject({ name: "子 文件夹", isDir: true });
    expect(entries[1]?.name).toBe("报告 final.pdf");
  }, 20_000);
});

describe("假 scrcpy 场景：投屏参数与进程行为", () => {
  const baseSettings: MirrorSettings = {
    quality: "均衡",
    screenOff: false,
    stayAwake: true,
    clipboardSync: true,
    windowMode: "custom",
  };

  it("buildScrcpyArgs 三档画质与开关组合", () => {
    expect(buildScrcpyArgs(SERIAL, baseSettings)).toEqual([
      "-s", SERIAL,
      "--window-title", "TwinLink 双生 · 手机投屏",
      "--max-size", "1440",
      "--video-bit-rate", "8M",
      "--max-fps", "60",
      "--video-buffer", "0",
      "--stay-awake",
    ]);
    const smooth = buildScrcpyArgs(SERIAL, {
      quality: "流畅",
      screenOff: true,
      stayAwake: false,
      clipboardSync: false,
      windowMode: "custom",
    });
    expect(smooth).toContain("1024");
    expect(smooth).toContain("--turn-screen-off");
    expect(smooth).toContain("--no-clipboard-autosync");
    expect(smooth).not.toContain("--stay-awake");
    const clear = buildScrcpyArgs(
      SERIAL,
      { ...baseSettings, quality: "清晰" },
      "C:\\Users\\you\\Desktop\\手机录屏.mp4",
    );
    expect(clear).toContain("1920");
    expect(clear.slice(-2)).toEqual([
      "--record",
      "C:\\Users\\you\\Desktop\\手机录屏.mp4",
    ]);
    expect(recordFileName(new Date(2026, 11, 30, 21, 30, 5))).toBe(
      "手机录屏-20261230-213005.mp4",
    );
  });

  it("scrcpy 启动后立即退出：退出码 1 + stderr，可再次启动正常实例", async () => {
    const args = buildScrcpyArgs(SERIAL, baseSettings);
    const exited = await runMock(MOCK_SCRCPY, args, scenario("scrcpy-exit-immediately"));
    expect(exited.code).toBe(1);
    expect(exited.stderr).toContain("Could not find any ADB device");

    const version = await runMock(MOCK_SCRCPY, ["--version"], scenario("online"));
    expect(version.code).toBe(0);
    expect(version.stdout).toContain("scrcpy");
  }, 20_000);

  it("scrcpy 长驻进程可被停止，录屏文件收尾（POSIX）", async () => {
    const recordPath = path.join(tmpRoot, "手机录屏-test.mp4");
    const child = spawn(
      process.execPath,
      [MOCK_SCRCPY, ...buildScrcpyArgs(SERIAL, baseSettings, recordPath)],
      { env: { ...process.env, ...scenario("online") }, stdio: "ignore" },
    );
    try {
      // 等进程起来并写好录屏占位文件。
      const deadline = Date.now() + 5_000;
      while (!fs.existsSync(recordPath) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(fs.existsSync(recordPath)).toBe(true);
      child.kill("SIGTERM");
      const code = await new Promise<number | null>((resolve) =>
        child.on("close", resolve),
      );
      if (process.platform !== "win32") {
        expect(code).toBe(0);
        expect(fs.readFileSync(recordPath, "utf8")).toContain("mock-record-finalized");
      }
    } finally {
      child.kill("SIGKILL");
    }
  }, 20_000);
});

describe("解析器边界（异常输入不崩）", () => {
  it("parseDevices：CRLF、daemon 行、mDNS 空格名、recovery、空输出", () => {
    const crlf =
      "List of devices attached\r\n" +
      "* daemon started successfully\r\n" +
      "adb-mock123 (2)\tdevice product:demo model:Demo_Phone transport_id:1\r\n" +
      "XYZ\trecovery transport_id:2\r\n";
    const devices = parseDevices(crlf);
    expect(devices).toHaveLength(2);
    expect(devices[0]).toMatchObject({
      serial: "adb-mock123 (2)",
      model: "Demo Phone",
      state: "device",
    });
    expect(devices[1]?.state).toBe("other");
    expect(parseDevices("")).toEqual([]);
    expect(parseDevices("List of devices attached\n\n")).toEqual([]);
    expect(parseDevices("完全不是 adb 输出\n第二行")).toEqual([]);
  });

  it("parseMdnsServices：IPv6 地址、非 adb 服务过滤、乱行跳过", () => {
    const out = [
      "List of discovered mdns services",
      "adb-abc\t_adb-tls-connect._tcp\t[fe80::1]:40001",
      "printer\t_ipp._tcp\t192.168.1.30:631",
      "garbage line without tabs",
      "",
    ].join("\n");
    expect(parseMdnsServices(out)).toEqual([
      {
        name: "adb-abc",
        type: "_adb-tls-connect._tcp",
        address: "[fe80::1]:40001",
      },
    ]);
  });

  it("parseBatteryLevel / parseDf / parseStatOutput 边界值", () => {
    expect(parseBatteryLevel("  level: 0\n")).toBe(0);
    expect(parseBatteryLevel("  level: 100\n")).toBe(100);
    expect(parseBatteryLevel("level: abc")).toBeNull();
    expect(parseDf("Filesystem 1K-blocks Used Available Use% Mounted on\n")).toBeNull();
    expect(
      parseDf("Filesystem 1K-blocks Used Available Use% Mounted on\n/dev/fuse 0 0 0 0% /sdcard\n"),
    ).toBeNull();
    const entries = parseStatOutput(
      "regular file|0|not-a-number|/sdcard/Download/a.txt\nbroken\n",
      "basename",
    );
    expect(entries).toEqual([
      { name: "a.txt", isDir: false, mtime: null, size: 0 },
    ]);
  });
});
