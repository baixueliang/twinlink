#!/usr/bin/env node
/* eslint-disable no-console -- 命令行脚本，输出汇总就是它的界面 */
/**
 * TwinLink 网页版后端压力 / 健壮性测试（可重复运行，零依赖）。
 *
 * 用法（在 web/ 目录）：
 *   npm run stress                 # 默认规模，约半分钟内
 *   node tests/stress/stress.mjs --quick
 *   STRESS_CYCLES=200 STRESS_CONCURRENCY=100 STRESS_ROUNDS=20 \
 *   STRESS_FILES=200 STRESS_MEMORY_REQUESTS=10000 node tests/stress/stress.mjs
 *
 * 做法：临时目录里写假 adb/scrcpy，以子进程起真服务 server/index.mjs
 * （目录全部指向临时目录，不碰真手机、不碰桌面/下载），然后跑四组：
 *   1. connect-loop   反复「查工具状态→adb devices→查投屏状态→停投屏」，
 *                     周期性起停假 scrcpy，并周期性发半截请求后粗暴断开 socket，
 *                     验证服务在客户端异常断开后仍存活；
 *   2. file-loop      连续上传（0B–1MB 循环）→下载回读校验 SHA-256→建目录→清理；
 *   3. concurrency    N 并发 × 多轮混合接口请求；
 *   4. memory         预热后分批打请求，逐批采子进程 RSS，看趋势粗查泄漏
 *                     （RSS 采样：Linux 读 /proc，macOS 用 ps；取不到则标 n/a）。
 * 输出每组成功率与延迟 p50/p95/p99/max，末尾一行 SUMMARY_JSON 供 CI 抓取。
 * 退出码：任一组成功率 < 99.5%、文件校验不一致、或 RSS 净增 > 80MB 时为 1。
 * 注：假工具是 POSIX shebang 脚本，本脚本限 Linux/macOS（CI 在 ubuntu 跑）。
 */
import { spawn, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform === "win32") {
  console.error("压力测试的假 adb/scrcpy 是 POSIX 脚本，请在 Linux/macOS 运行（CI 用 ubuntu）。");
  process.exit(2);
}

const quick = process.argv.includes("--quick");
const num = (name, dflt) => {
  const v = Number(process.env[name]);
  return Number.isInteger(v) && v > 0 ? v : dflt;
};
const CFG = {
  cycles: num("STRESS_CYCLES", quick ? 20 : 60),
  files: num("STRESS_FILES", quick ? 20 : 60),
  concurrency: num("STRESS_CONCURRENCY", quick ? 20 : 50),
  rounds: num("STRESS_ROUNDS", quick ? 4 : 8),
  memoryRequests: num("STRESS_MEMORY_REQUESTS", quick ? 1000 : 3000),
  memoryBatch: 250,
};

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

/* ---------- 夹具：临时目录 + 假工具 + 子进程服务 ---------- */
const root = fs.mkdtempSync(path.join(os.tmpdir(), "twinlink-stress-"));
const dirs = {
  desktop: path.join(root, "Desktop"),
  downloads: path.join(root, "Downloads"),
  cache: path.join(root, "cache"),
  dist: path.join(root, "dist"),
  bin: path.join(root, "bin"),
};
for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(dirs.dist, "index.html"), "<!doctype html><title>stress</title>");

function fakeTool(name, body) {
  const file = path.join(dirs.bin, name);
  // 用 /bin/sh 而非 Node：真 adb/scrcpy 是原生二进制，Node 假工具的启动
  // 开销（~100ms）会把延迟数字测成假工具的、不是服务的。
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
}
const fakeAdb = fakeTool(
  "adb",
  `if [ "$1" = "devices" ]; then
     printf 'List of devices attached\\n192.168.1.10:37123\\tdevice model:Stress_Phone\\n'
   else
     printf '%s\\n' "$*"
   fi`,
);
const fakeScrcpy = fakeTool(
  "scrcpy",
  `trap 'kill $! 2>/dev/null; exit 0' TERM INT
   sleep 3600 &
   wait $!`,
);

const port = await new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once("error", reject);
  s.listen(0, "127.0.0.1", () => {
    const p = s.address().port;
    s.close(() => resolve(p));
  });
});
const base = `http://127.0.0.1:${port}`;
const serverEntry = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "server",
  "index.mjs",
);
const child = spawn(process.execPath, [serverEntry], {
  env: {
    ...process.env,
    TWINLINK_PORT: String(port),
    TWINLINK_ADB: fakeAdb,
    TWINLINK_SCRCPY: fakeScrcpy,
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
  const res = await fetch(`${base}${route}`, init);
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* 静态页等非 JSON */
  }
  return { status: res.status, json, text };
}
const postJson = (route, body) =>
  req(route, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

function childRssMb() {
  try {
    if (process.platform === "linux") {
      const m = fs
        .readFileSync(`/proc/${child.pid}/status`, "utf8")
        .match(/VmRSS:\s*(\d+)\s*kB/);
      return m ? Number(m[1]) / 1024 : null;
    }
    const out = execFileSync("ps", ["-o", "rss=", "-p", String(child.pid)], {
      encoding: "utf8",
    });
    const kb = Number(out.trim());
    return Number.isFinite(kb) && kb > 0 ? kb / 1024 : null;
  } catch {
    return null;
  }
}

/** 发半截 HTTP 请求后立刻粗暴断开，模拟客户端掉线/浏览器被杀。 */
function abruptDisconnect() {
  return new Promise((resolve) => {
    const sock = net.connect(port, "127.0.0.1", () => {
      sock.write("POST /api/run HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 9999\r\n\r\n{\"program\":");
      setTimeout(() => {
        sock.destroy();
        resolve();
      }, 10);
    });
    sock.on("error", () => resolve());
  });
}

const results = [];
let memory = null;
try {
  // 等服务就绪
  const deadline = Date.now() + 15_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`服务子进程提前退出：\n${childLog}`);
    try {
      const r = await req("/api/dirs");
      if (r.status === 200) break;
    } catch {
      /* 还没起来 */
    }
    assert(Date.now() < deadline, "服务 15s 内未就绪");
    await new Promise((r) => setTimeout(r, 100));
  }
  console.log(`服务已起 ${base}（pid ${child.pid}，临时目录 ${root}）`);
  console.log(`规模：${JSON.stringify(CFG)}`);

  /* 1. 连接/断开循环 */
  {
    const s = new Stats("connect-loop");
    for (let i = 0; i < CFG.cycles; i += 1) {
      await s.run(async () => {
        const ts = await req("/api/tool-status");
        assert(ts.status === 200 && ts.json.adb, `tool-status 异常 ${ts.status}`);
        const run = await postJson("/api/run", { program: fakeAdb, args: ["devices"] });
        assert(run.status === 200 && run.json.stdout.includes("Stress_Phone"), "adb devices 异常");
        const running = await req("/api/scrcpy/running");
        assert(running.status === 200, "scrcpy/running 异常");
        if (i % 15 === 0) {
          const start = await postJson("/api/scrcpy/start", { program: fakeScrcpy, args: [] });
          assert(start.status === 200 && start.json.ok, "scrcpy start 异常");
          const stop = await postJson("/api/scrcpy/stop", {});
          assert(stop.status === 200 && stop.json.ok, "scrcpy stop 异常");
        }
        if (i % 10 === 9) {
          await abruptDisconnect();
          const alive = await req("/api/dirs");
          assert(alive.status === 200, "粗暴断开后服务无响应");
        }
      });
    }
    results.push(s.summary());
  }

  /* 2. 连续文件操作：上传→下载校验→建目录→清理 */
  {
    const s = new Stats("file-loop");
    const sizes = [0, 1024, 64 * 1024, 512 * 1024, 1024 * 1024];
    for (let i = 0; i < CFG.files; i += 1) {
      await s.run(async () => {
        const size = sizes[i % sizes.length];
        const payload = crypto.randomBytes(size);
        const up = await fetch(`${base}/api/upload`, {
          method: "POST",
          headers: { "x-filename": encodeURIComponent(`stress-${i}.bin`) },
          body: payload,
        });
        const upJson = await up.json();
        if (size === 0) {
          // 服务端设计：空文件 400 不落盘（server.test.mjs 同断言），这里验拒绝而非成功
          assert(up.status === 400, `空文件应被拒 400，实际 ${up.status}`);
          return;
        }
        assert(up.status === 200 && upJson.size === size, `upload 异常 ${up.status}`);
        const down = await fetch(`${base}/api/file?path=${encodeURIComponent(upJson.path)}`);
        const got = Buffer.from(await down.arrayBuffer());
        assert(down.status === 200, `download 异常 ${down.status}`);
        assert(
          crypto.createHash("sha256").update(got).digest("hex") ===
            crypto.createHash("sha256").update(payload).digest("hex"),
          "下载内容与上传不一致",
        );
        const prep = await postJson("/api/prepare-dir", {
          path: path.join(dirs.cache, `prep-${i % 5}`),
        });
        assert(prep.status === 200 && prep.json.ok, "prepare-dir 异常");
        fs.rmSync(path.dirname(upJson.path), { recursive: true, force: true });
      });
    }
    results.push(s.summary());
  }

  /* 3. 并发混合请求 */
  {
    const s = new Stats("concurrency");
    const jobs = [
      () => req("/api/dirs"),
      () => req("/api/tool-status"),
      () => req("/api/scrcpy/running"),
      () => postJson("/api/run", { program: fakeAdb, args: ["devices"] }),
      () => req("/api/proxy"),
    ];
    for (let round = 0; round < CFG.rounds; round += 1) {
      await Promise.all(
        Array.from({ length: CFG.concurrency }, (_, i) =>
          s.run(async () => {
            const r = await jobs[(round * CFG.concurrency + i) % jobs.length]();
            assert(r.status === 200, `并发请求状态 ${r.status}`);
          }),
        ),
      );
    }
    results.push(s.summary());
  }

  /* 4. 内存趋势：预热后分批请求，逐批采 RSS */
  {
    const s = new Stats("memory");
    const hit = async (i) => {
      const r = i % 2 ? await req("/api/tool-status") : await req("/api/dirs");
      assert(r.status === 200, `memory 请求状态 ${r.status}`);
    };
    for (let i = 0; i < 200; i += 1) await hit(i); // 预热（JIT/连接池）
    await new Promise((r) => setTimeout(r, 300));
    const samples = [{ after: 0, rssMb: childRssMb() }];
    let done = 0;
    while (done < CFG.memoryRequests) {
      const batch = Math.min(CFG.memoryBatch, CFG.memoryRequests - done);
      // 批内 20 并发，避免纯串行把时间拉长；统计仍逐请求计。
      for (let i = 0; i < batch; i += 20) {
        await Promise.all(
          Array.from({ length: Math.min(20, batch - i) }, (_, j) =>
            s.run(() => hit(done + i + j)),
          ),
        );
      }
      done += batch;
      await new Promise((r) => setTimeout(r, 100));
      samples.push({ after: done, rssMb: childRssMb() });
    }
    const valid = samples.filter((x) => x.rssMb !== null);
    let slope = null;
    if (valid.length >= 2) {
      // 最小二乘斜率，单位 MB / 1000 请求
      const n = valid.length;
      const mx = valid.reduce((a, x) => a + x.after, 0) / n;
      const my = valid.reduce((a, x) => a + x.rssMb, 0) / n;
      const numS = valid.reduce((a, x) => a + (x.after - mx) * (x.rssMb - my), 0);
      const denS = valid.reduce((a, x) => a + (x.after - mx) ** 2, 0);
      slope = denS ? +((numS / denS) * 1000).toFixed(3) : null;
    }
    memory = {
      requests: CFG.memoryRequests,
      rssStartMb: valid[0] ? +valid[0].rssMb.toFixed(1) : null,
      rssEndMb: valid.at(-1) ? +valid.at(-1).rssMb.toFixed(1) : null,
      rssDeltaMb:
        valid.length >= 2 ? +(valid.at(-1).rssMb - valid[0].rssMb).toFixed(1) : null,
      rssPeakMb: valid.length ? +Math.max(...valid.map((x) => x.rssMb)).toFixed(1) : null,
      slopeMbPer1000Req: slope,
      samples: samples.map((x) => ({
        after: x.after,
        rssMb: x.rssMb === null ? null : +x.rssMb.toFixed(1),
      })),
    };
    results.push(s.summary());
  }
} finally {
  child.kill("SIGTERM");
  await Promise.race([
    new Promise((r) => child.once("exit", r)),
    new Promise((r) => setTimeout(r, 5000)).then(() => child.kill("SIGKILL")),
  ]);
  fs.rmSync(root, { recursive: true, force: true });
}

console.log("\n=== 压力测试汇总 ===");
for (const r of results) {
  console.log(
    `${r.name.padEnd(14)} total=${r.total} ok=${r.ok} fail=${r.fail} 成功率=${r.successRate}% ` +
      `p50=${r.p50ms}ms p95=${r.p95ms}ms p99=${r.p99ms}ms max=${r.maxMs}ms` +
      (r.errors.length ? ` errors=${JSON.stringify(r.errors)}` : ""),
  );
}
if (memory) {
  console.log(
    `memory         requests=${memory.requests} RSS ${memory.rssStartMb}MB -> ${memory.rssEndMb}MB ` +
      `(Δ${memory.rssDeltaMb}MB, peak ${memory.rssPeakMb}MB, 斜率 ${memory.slopeMbPer1000Req}MB/千请求)`,
  );
}
const failed =
  results.some((r) => r.successRate < 99.5) ||
  (memory?.rssDeltaMb !== null && memory?.rssDeltaMb > 80);
console.log(`SUMMARY_JSON ${JSON.stringify({ config: CFG, results, memory, passed: !failed })}`);
process.exit(failed ? 1 : 0);
