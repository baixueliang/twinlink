#!/usr/bin/env node
/* eslint-disable no-console -- 命令行脚本，输出报告就是它的界面 */
/**
 * TwinLink 长稳（soak）/ 回归脚本：可重复运行，零依赖，只需 Node >= 20。
 *
 * 做法：临时目录装假 adb/scrcpy（tests/mock-adb），以子进程起真网页版后端
 * （web/server/index.mjs，目录全指向临时目录，不碰真手机/桌面/下载），
 * 脚本内再起一个假手机伴侣服务（/v1/ping、/v1/clipboard），然后按周期循环：
 *
 *   1. reconnect  连接重连：切 dropped（掉线）→ devices 为空 → 切 online →
 *                 adb connect → devices 含设备；每 5 轮多插一次 unauthorized 瞬态。
 *   2. mirror     投屏起停：原生 scrcpy start → running=true → 保持数秒 →
 *                 stop → running=false。注意：假 scrcpy 无真画面，这一步只验
 *                 进程起停与状态合并；真机出画（H.264 首帧/帧率）不在本脚本范围。
 *   3. send       发送：上传文件 → /api/file 回读校验 + adb push 到手机 Download → adb pull 占位核对
 *                 校验 SHA-256；剪贴板桌面→手机（经 /api/companion/clipboard
 *                 到假手机）与手机→桌面（POST 伴侣端口 /v1/clipboard +
 *                 /v1/notifications，再 GET /api/companion/events drain 核对）。
 *   4. sync-ping  同步 ping：GET 假手机 /v1/ping + 带 token 读桌面伴侣
 *                 GET /v1/settings，逐轮测延迟。
 *   5. leak       内存/进程泄漏：逐轮采后端子进程 RSS、后代进程数、打开的
 *                 fd 数（Linux /proc；macOS 用 ps 采 RSS，其余标 n/a），
 *                 结束时看 RSS 净增/斜率、后代进程与 fd 是否回到基线、有无僵尸。
 *
 * 用法（仓库根目录）：
 *   node tests/soak/soak.mjs --quick            # 约 60 秒冒烟（CI/本地快验）
 *   node tests/soak/soak.mjs --minutes 30       # 真长稳 30 分钟（默认 30）
 *   node tests/soak/soak.mjs --seconds 90 --interval 2
 *   SOAK_MINUTES=120 node tests/soak/soak.mjs   # 环境变量同理（参数优先）
 *   node tests/soak/soak.mjs --quick --out /tmp/soak-report   # 指定报告目录
 *
 * 报告：默认写 tests/soak/reports/<时间戳>/report.json + report.md
 * （reports/ 已 gitignore，不入库）；末尾一行 SUMMARY_JSON 供 CI 抓取。
 * 退出码：任一组成功率 < 99%、文件校验不一致、RSS 净增 > 80MB、或结束时
 * 后代进程/fd 明显高于基线（进程 +2 以上 / fd +20 以上）时为 1。
 *
 * 未覆盖（必须真机，见 docs/真机测试清单.md 与本目录 README）：
 * 真机无线调试配对与断线自愈时序、scrcpy 真画面出画与帧率、安卓伴侣保活
 * （锁屏/杀后台后通知与 ping）、小时级真机长稳。本脚本跑满时长只证明
 * 「假工具 + 真后端」链路不漏不崩，不等于真机长稳已验。
 * 限 Linux/macOS（假工具是 POSIX 脚本；Windows 请在 WSL/CI ubuntu 跑）。
 */
import { spawn, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { installMockTools } from "../mock-adb/install.mjs";

if (process.platform === "win32") {
  console.error("soak 的假 adb/scrcpy 是 POSIX 脚本，请在 Linux/macOS（或 WSL）运行。");
  process.exit(2);
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(HERE, "..", "..");

/* ---------- 参数 ---------- */
const argv = process.argv.slice(2);
const argVal = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : null;
};
const quick = argv.includes("--quick");
const seconds = Number(
  argVal("--seconds") ??
    (argVal("--minutes") ? Number(argVal("--minutes")) * 60 : null) ??
    (process.env.SOAK_SECONDS ? Number(process.env.SOAK_SECONDS) : null) ??
    (process.env.SOAK_MINUTES ? Number(process.env.SOAK_MINUTES) * 60 : null) ??
    (quick ? 60 : 30 * 60),
);
const intervalSec = Number(argVal("--interval") ?? process.env.SOAK_INTERVAL ?? (quick ? 2 : 5));
const mirrorHoldMs = Number(argVal("--mirror-hold-ms") ?? 3000);
if (!Number.isFinite(seconds) || seconds < 10) {
  console.error(`时长不合法：${seconds} 秒（至少 10 秒；--quick 约 60 秒）`);
  process.exit(2);
}
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const outDir = path.resolve(argVal("--out") ?? path.join(HERE, "reports", stamp));

/* ---------- 统计 ---------- */
class Stats {
  constructor(name) {
    this.name = name;
    this.ok = 0;
    this.fail = 0;
    this.lat = [];
    this.errors = [];
  }
  async run(fn) {
    const t0 = performance.now();
    try {
      await fn();
      this.ok += 1;
    } catch (err) {
      this.fail += 1;
      if (this.errors.length < 5) this.errors.push(String(err?.message ?? err));
    } finally {
      this.lat.push(performance.now() - t0);
    }
  }
  summary() {
    const sorted = [...this.lat].sort((a, b) => a - b);
    const pct = (p) =>
      sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] : 0;
    const total = this.ok + this.fail;
    return {
      name: this.name,
      total,
      ok: this.ok,
      fail: this.fail,
      successRate: total ? +(100 * (this.ok / total)).toFixed(2) : 100,
      p50ms: +pct(50).toFixed(1),
      p95ms: +pct(95).toFixed(1),
      p99ms: +pct(99).toFixed(1),
      maxMs: +(sorted.at(-1) ?? 0).toFixed(1),
      errors: this.errors,
    };
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- 夹具：临时目录 + 假工具 + 真后端子进程 + 假手机 ---------- */
const root = fs.mkdtempSync(path.join(os.tmpdir(), "twinlink-soak-"));
const dirs = {
  desktop: path.join(root, "Desktop"),
  downloads: path.join(root, "Downloads"),
  cache: path.join(root, "cache"),
  dist: path.join(root, "dist"),
};
for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(dirs.dist, "index.html"), "<!doctype html><title>soak</title>");
const mock = installMockTools(root, { config: { scenario: "online" } });

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}
const port = await freePort();
const companionPort = await freePort(); // 注意：设 0 会被 index.mjs 回退到 49321，必须给真空闲端口
const base = `http://127.0.0.1:${port}`;
const SERIAL = "192.168.1.10:37123";
const TOKEN = "soak-token-0123456789";

// 假手机伴侣：只实现 soak 用到的 /v1/ping 与 /v1/clipboard，记录收到的剪贴板。
const phoneReceived = [];
const phone = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://twinlink.local");
  const send = (code, obj) => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(obj));
  };
  if (req.method === "GET" && url.pathname === "/v1/ping") {
    return send(200, { app: "twinlink", v: 1, name: "Soak_Phone", role: "phone", time: Date.now() });
  }
  if (req.method === "POST" && url.pathname === "/v1/clipboard") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      try {
        phoneReceived.push(JSON.parse(body).text);
      } catch {
        /* 坏 JSON 记空串，下面断言会抓到 */
        phoneReceived.push("");
      }
      send(200, { ok: true });
    });
    return;
  }
  send(404, { error: "not found" });
});
await new Promise((resolve) => phone.listen(0, "127.0.0.1", resolve));
const phonePort = phone.address().port;

const child = spawn(process.execPath, [path.join(REPO, "web", "server", "index.mjs")], {
  env: {
    ...process.env,
    ...mock.env(),
    TWINLINK_PORT: String(port),
    TWINLINK_COMPANION_PORT: String(companionPort),
    TWINLINK_DESKTOP_DIR: dirs.desktop,
    TWINLINK_DOWNLOADS_DIR: dirs.downloads,
    TWINLINK_CACHE_DIR: dirs.cache,
    TWINLINK_DIST: dirs.dist,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let childLog = "";
child.stdout.on("data", (c) => (childLog += c));
child.stderr.on("data", (c) => (childLog += c));

async function req(route, init) {
  const res = await fetch(`${base}${route}`, { signal: AbortSignal.timeout(15_000), ...init });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* 非 JSON */
  }
  return { status: res.status, json, text };
}
const postJson = (route, body) =>
  req(route, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const adbRun = (args) => postJson("/api/run", { program: mock.adb, args });

/* ---------- 泄漏采样 ---------- */
function descendants(rootPid) {
  // 一次 ps 拿全表，BFS 后代；顺带数僵尸。ps 不可用返回 null。
  try {
    const out = execFileSync("ps", ["-eo", "pid=,ppid=,stat="], { encoding: "utf8" });
    const kids = new Map();
    const stat = new Map();
    for (const line of out.split("\n")) {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)/);
      if (!m) continue;
      const [, pid, ppid, st] = m;
      if (!kids.has(+ppid)) kids.set(+ppid, []);
      kids.get(+ppid).push(+pid);
      stat.set(+pid, st);
    }
    const found = [];
    const queue = [...(kids.get(rootPid) ?? [])];
    while (queue.length) {
      const pid = queue.shift();
      found.push(pid);
      queue.push(...(kids.get(pid) ?? []));
    }
    return { count: found.length, zombies: found.filter((p) => stat.get(p)?.startsWith("Z")).length };
  } catch {
    return null;
  }
}
function sampleLeak() {
  let rssMb = null;
  let fds = null;
  try {
    if (process.platform === "linux") {
      const m = fs.readFileSync(`/proc/${child.pid}/status`, "utf8").match(/VmRSS:\s*(\d+)\s*kB/);
      rssMb = m ? Number(m[1]) / 1024 : null;
      fds = fs.readdirSync(`/proc/${child.pid}/fd`).length;
    } else {
      const out = execFileSync("ps", ["-o", "rss=", "-p", String(child.pid)], { encoding: "utf8" });
      const kb = Number(out.trim());
      rssMb = Number.isFinite(kb) && kb > 0 ? kb / 1024 : null;
    }
  } catch {
    /* 进程已退或取不到，标 null */
  }
  const desc = descendants(child.pid);
  return {
    atSec: +((Date.now() - startedAt) / 1000).toFixed(1),
    rssMb: rssMb === null ? null : +rssMb.toFixed(1),
    fds,
    descendants: desc?.count ?? null,
    zombies: desc?.zombies ?? null,
  };
}

/* ---------- 主循环 ---------- */
const groups = {
  reconnect: new Stats("reconnect"),
  mirror: new Stats("mirror"),
  send: new Stats("send"),
  syncPing: new Stats("sync-ping"),
};
const leakSamples = [];
let cycles = 0;
let fileMismatches = 0;
const startedAt = Date.now();
const deadline = startedAt + seconds * 1000;
let baseline = null;
let fatal = null;

try {
  // 等服务就绪 + 登记伴侣 token（手机→桌面方向要靠它过鉴权）
  const readyDeadline = Date.now() + 15_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`后端子进程提前退出：\n${childLog}`);
    try {
      const r = await req("/api/dirs");
      if (r.status === 200) break;
    } catch {
      /* 还没起来 */
    }
    assert(Date.now() < readyDeadline, "后端 15s 内未就绪");
    await sleep(100);
  }
  const reg = await postJson("/api/companion/tokens", { tokens: [TOKEN] });
  assert(reg.status === 200, `登记伴侣 token 失败 ${reg.status}`);
  console.log(
    `soak 开始：后端 ${base}（pid ${child.pid}）伴侣端口 ${companionPort} 假手机 :${phonePort}` +
      ` 时长 ${seconds}s 周期 ${intervalSec}s 临时目录 ${root}`,
  );

  while (Date.now() < deadline) {
    cycles += 1;
    const cycleStart = Date.now();

    // 1. 连接重连：掉线 →（每 5 轮未授权瞬态）→ 回线 → connect → 在线
    await groups.reconnect.run(async () => {
      // 先 disconnect 清掉 mock 的 stateful 已连接记录，再切 dropped 模拟掉线，
      // 否则 state 里连过的地址会一直并入 devices 输出（mock 语义，见其 README）。
      await adbRun(["disconnect", SERIAL]);
      mock.setConfig({ scenario: "dropped" });
      const dropped = await adbRun(["devices", "-l"]);
      assert(dropped.status === 200 && !dropped.json.stdout.includes(SERIAL), "掉线后 devices 仍含设备");
      if (cycles % 5 === 0) {
        mock.setConfig({ scenario: "unauthorized" });
        const unauth = await adbRun(["devices", "-l"]);
        assert(unauth.json.stdout.includes("unauthorized"), "unauthorized 瞬态未出现");
      }
      mock.setConfig({ scenario: "online" });
      const conn = await adbRun(["connect", SERIAL]);
      assert(conn.status === 200 && /connected/.test(conn.json.stdout), `adb connect 异常：${conn.json?.stdout}`);
      const devices = await adbRun(["devices", "-l"]);
      assert(devices.json.stdout.includes(SERIAL), "重连后 devices 不含设备");
    });

    // 2. 投屏起停（假 scrcpy 只验进程与状态，真出画待真机）
    await groups.mirror.run(async () => {
      const start = await postJson("/api/scrcpy/start", {
        program: mock.scrcpy,
        args: ["-s", SERIAL],
        serial: SERIAL,
      });
      assert(start.status === 200 && start.json.ok, `scrcpy start 异常 ${start.status} ${start.text}`);
      const running = await req(`/api/scrcpy/running?serial=${encodeURIComponent(SERIAL)}`);
      assert(running.json.running === true, "投屏起后 running 不为 true");
      await sleep(mirrorHoldMs);
      const still = await req(`/api/scrcpy/running?serial=${encodeURIComponent(SERIAL)}`);
      assert(still.json.running === true, "投屏保持期间进程提前退出");
      const stop = await postJson("/api/scrcpy/stop", { serial: SERIAL });
      assert(stop.status === 200 && stop.json.ok, "scrcpy stop 异常");
      const after = await req(`/api/scrcpy/running?serial=${encodeURIComponent(SERIAL)}`);
      assert(after.json.running === false, "投屏停后 running 仍为 true（进程泄漏嫌疑）");
    });

    // 3. 发送：文件往返校验 + 剪贴板双向 + 通知入队
    await groups.send.run(async () => {
      const payload = crypto.randomBytes(64 * 1024);
      const name = `soak-${cycles}.bin`;
      const up = await fetch(`${base}/api/upload`, {
        method: "POST",
        headers: { "x-filename": encodeURIComponent(name) },
        body: payload,
        signal: AbortSignal.timeout(15_000),
      });
      const upJson = await up.json();
      assert(up.status === 200 && upJson.size === payload.length, `upload 异常 ${up.status}`);
      const push = await adbRun(["-s", SERIAL, "push", upJson.path, `/sdcard/Download/${name}`]);
      assert(push.status === 200 && push.json.code === 0, `adb push 异常：${push.json?.stderr}`);
      const pulled = path.join(dirs.cache, `pull-${cycles}.bin`);
      const pull = await adbRun(["-s", SERIAL, "pull", `/sdcard/Download/${name}`, pulled]);
      assert(pull.status === 200 && pull.json.code === 0, `adb pull 异常：${pull.json?.stderr}`);
      // 内容完整性走真后端 upload→/api/file 回读校验 SHA-256；
      // 假 adb pull 只写占位内容（mock-pull:<远端路径>），不回放 push 的字节，
      // 故 pull 只断言占位精确、文件非空，真机文件往返字节一致待真机清单。
      const down = await fetch(`${base}/api/file?path=${encodeURIComponent(upJson.path)}`, {
        signal: AbortSignal.timeout(15_000),
      });
      const gotDown = Buffer.from(await down.arrayBuffer());
      const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
      if (sha(gotDown) !== sha(payload)) fileMismatches += 1;
      assert(down.status === 200 && sha(gotDown) === sha(payload), "下载回读内容与上传不一致");
      const got = fs.readFileSync(pulled, "utf8");
      assert(got === `mock-pull:/sdcard/Download/${name}\n`, `pull 占位内容异常：${got}`);
      fs.rmSync(path.dirname(upJson.path), { recursive: true, force: true });
      fs.rmSync(pulled, { force: true });

      const clipText = `soak-clip-${cycles}`;
      const toPhone = await postJson("/api/companion/clipboard", {
        host: "127.0.0.1",
        port: phonePort,
        token: TOKEN,
        text: clipText,
      });
      assert(toPhone.status === 200, `剪贴板桌面→手机异常 ${toPhone.status}`);
      assert(phoneReceived.at(-1) === clipText, "假手机未收到剪贴板文本");

      const auth = { "content-type": "application/json", authorization: `Bearer ${TOKEN}` };
      const fromPhone = await fetch(`http://127.0.0.1:${companionPort}/v1/clipboard`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ text: `${clipText}-back` }),
        signal: AbortSignal.timeout(10_000),
      });
      assert(fromPhone.status === 200, `剪贴板手机→桌面异常 ${fromPhone.status}`);
      const notif = await fetch(`http://127.0.0.1:${companionPort}/v1/notifications`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ app: "Soak", title: `soak-${cycles}`, text: "ping" }),
        signal: AbortSignal.timeout(10_000),
      });
      assert(notif.status === 200, `通知手机→桌面异常 ${notif.status}`);
      const events = await req("/api/companion/events");
      assert(
        events.json.clipboard?.some((c) => (c.text ?? c) === `${clipText}-back` || JSON.stringify(c).includes(`${clipText}-back`)),
        "events drain 未见手机剪贴板",
      );
      assert(
        events.json.notifications?.some((n) => JSON.stringify(n).includes(`soak-${cycles}`)),
        "events drain 未见手机通知",
      );
    });

    // 4. 同步 ping：假手机 /v1/ping + 桌面伴侣带 token 读 settings
    await groups.syncPing.run(async () => {
      const ping = await fetch(`http://127.0.0.1:${phonePort}/v1/ping`, {
        signal: AbortSignal.timeout(5_000),
      });
      const pingJson = await ping.json();
      assert(ping.status === 200 && pingJson.app === "twinlink", "假手机 /v1/ping 异常");
      const settings = await fetch(`http://127.0.0.1:${companionPort}/v1/settings`, {
        headers: { authorization: `Bearer ${TOKEN}` },
        signal: AbortSignal.timeout(5_000),
      });
      assert(settings.status === 200, `桌面伴侣 /v1/settings 异常 ${settings.status}`);
      await settings.text();
    });

    // 5. 泄漏采样（首轮后记基线：此时各通道都跑过一遍）
    await sleep(300);
    const sample = sampleLeak();
    leakSamples.push(sample);
    // 基线取第 3 轮：前两轮含 JIT/连接池预热，拿首轮当基线会把预热涨幅误报成泄漏。
    if (!baseline && cycles >= 3) baseline = sample;
    if (cycles % 10 === 0 || Date.now() >= deadline) {
      console.log(
        `[${sample.atSec}s] 第 ${cycles} 轮 RSS=${sample.rssMb}MB 后代进程=${sample.descendants}` +
          ` fd=${sample.fds} 僵尸=${sample.zombies}` +
          ` 成功率 reconnect=${groups.reconnect.summary().successRate}%` +
          ` mirror=${groups.mirror.summary().successRate}%` +
          ` send=${groups.send.summary().successRate}%` +
          ` sync-ping=${groups.syncPing.summary().successRate}%`,
      );
    }

    const elapsed = Date.now() - cycleStart;
    const wait = Math.min(intervalSec * 1000 - elapsed, deadline - Date.now());
    if (wait > 0) await sleep(wait);
  }
} catch (err) {
  fatal = String(err?.message ?? err);
  console.error(`soak 中断：${fatal}`);
} finally {
  phone.close();
  child.kill("SIGTERM");
  await Promise.race([
    new Promise((r) => child.once("exit", r)),
    sleep(5000).then(() => child.kill("SIGKILL")),
  ]);
  fs.rmSync(root, { recursive: true, force: true });
}

/* ---------- 汇总与报告 ---------- */
const elapsedSec = +((Date.now() - startedAt) / 1000).toFixed(1);
const results = Object.values(groups).map((g) => g.summary());
const last = leakSamples.at(-1) ?? null;
const rssValid = leakSamples.filter(
  (s) => s.rssMb !== null && (!baseline || s.atSec >= baseline.atSec),
);
let slope = null;
if (rssValid.length >= 2) {
  const n = rssValid.length;
  const mx = rssValid.reduce((a, s) => a + s.atSec, 0) / n;
  const my = rssValid.reduce((a, s) => a + s.rssMb, 0) / n;
  const den = rssValid.reduce((a, s) => a + (s.atSec - mx) ** 2, 0);
  slope = den ? +(((rssValid.reduce((a, s) => a + (s.atSec - mx) * (s.rssMb - my), 0) / den) * 3600).toFixed(2)) : null;
}
const leak = {
  baseline,
  final: last,
  rssStartMb: baseline?.rssMb ?? null,
  rssEndMb: last?.rssMb ?? null,
  rssDeltaMb:
    baseline?.rssMb != null && last?.rssMb != null ? +(last.rssMb - baseline.rssMb).toFixed(1) : null,
  rssPeakMb: rssValid.length ? Math.max(...rssValid.map((s) => s.rssMb)) : null,
  rssSlopeMbPerHour: slope,
  descendantsDelta:
    baseline?.descendants != null && last?.descendants != null
      ? last.descendants - baseline.descendants
      : null,
  fdsDelta: baseline?.fds != null && last?.fds != null ? last.fds - baseline.fds : null,
  zombiesMax: leakSamples.reduce((a, s) => Math.max(a, s.zombies ?? 0), 0),
  samples: leakSamples,
};
const failed =
  fatal !== null ||
  results.some((r) => r.total === 0 || r.successRate < 99) ||
  fileMismatches > 0 ||
  (leak.rssDeltaMb !== null && leak.rssDeltaMb > 80) ||
  (leak.descendantsDelta !== null && leak.descendantsDelta > 2) ||
  (leak.fdsDelta !== null && leak.fdsDelta > 20) ||
  leak.zombiesMax > 0;

const report = {
  kind: "twinlink-soak",
  startedAt: new Date(startedAt).toISOString(),
  plannedSeconds: seconds,
  elapsedSeconds: elapsedSec,
  intervalSeconds: intervalSec,
  cycles,
  platform: `${process.platform} ${os.release()} node ${process.version}`,
  scope:
    "假 adb/scrcpy + 假手机伴侣 + 真网页版后端；真机出画/配对/保活/小时级真机长稳未验（见 tests/soak/README.md）",
  results,
  fileMismatches,
  leak: { ...leak, samples: undefined, sampleCount: leakSamples.length },
  fatal,
  passed: !failed,
};

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, "report.json"), JSON.stringify({ ...report, leak }, null, 2));
const md = [
  `# TwinLink soak 报告（${report.startedAt}）`,
  "",
  `- 计划 ${seconds}s，实际 ${elapsedSec}s，周期 ${intervalSec}s，共 ${cycles} 轮；平台 ${report.platform}`,
  `- 范围：${report.scope}`,
  `- 结论：**${failed ? "未通过" : "通过"}**${fatal ? `（中断：${fatal}）` : ""}`,
  "",
  "| 组 | 总量 | 成功率 | p50 | p95 | p99 | max |",
  "|---|---|---|---|---|---|---|",
  ...results.map(
    (r) =>
      `| ${r.name} | ${r.total} | ${r.successRate}% | ${r.p50ms}ms | ${r.p95ms}ms | ${r.p99ms}ms | ${r.maxMs}ms |`,
  ),
  "",
  `- 文件校验不一致：${fileMismatches} 次`,
  `- RSS ${leak.rssStartMb}MB → ${leak.rssEndMb}MB（Δ${leak.rssDeltaMb}MB，峰值 ${leak.rssPeakMb}MB，斜率 ${leak.rssSlopeMbPerHour}MB/小时${elapsedSec < 600 ? "，短跑斜率仅供参考、长稳才有意义" : ""}）`,
  `- 后代进程 Δ${leak.descendantsDelta}，fd Δ${leak.fdsDelta}，僵尸峰值 ${leak.zombiesMax}（采样 ${leakSamples.length} 次）`,
  ...results.filter((r) => r.errors.length).map((r) => `- ${r.name} 错误样本：${r.errors.join("；")}`),
  "",
].join("\n");
fs.writeFileSync(path.join(outDir, "report.md"), md);

console.log("\n=== soak 汇总 ===");
for (const r of results) {
  console.log(
    `${r.name.padEnd(10)} total=${r.total} ok=${r.ok} fail=${r.fail} 成功率=${r.successRate}% ` +
      `p50=${r.p50ms}ms p95=${r.p95ms}ms p99=${r.p99ms}ms max=${r.maxMs}ms` +
      (r.errors.length ? ` errors=${JSON.stringify(r.errors)}` : ""),
  );
}
console.log(
  `leak       RSS ${leak.rssStartMb}MB -> ${leak.rssEndMb}MB (Δ${leak.rssDeltaMb}MB, 斜率 ${leak.rssSlopeMbPerHour}MB/小时)` +
    ` 后代进程Δ${leak.descendantsDelta} fdΔ${leak.fdsDelta} 僵尸峰值${leak.zombiesMax}`,
);
console.log(`报告：${path.join(outDir, "report.md")}`);
console.log(`SUMMARY_JSON ${JSON.stringify(report)}`);
process.exit(failed ? 1 : 0);
