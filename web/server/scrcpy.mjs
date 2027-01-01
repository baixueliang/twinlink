/**
 * scrcpy 长驻进程管理：启动（已有实例先停旧的）、查询、优雅停止。
 *
 * 优雅停止是为了让录屏 MP4 正常收尾：
 * - macOS/Linux 发 SIGTERM；
 * - Windows 用 taskkill /PID <pid> /T（不带 /F，给窗口发 WM_CLOSE）；
 * - 等 3 秒还不退再强杀（SIGKILL / taskkill /F /T）。
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { runRaw } from "./runner.mjs";

/** 从 scrcpy 参数里取 -s 后的 serial（多设备分键兜底）。 */
export function serialFromArgs(args) {
  if (!Array.isArray(args)) return null;
  const idx = args.indexOf("-s");
  return idx >= 0 && typeof args[idx + 1] === "string" ? args[idx + 1] : null;
}

/** 多开投屏上限：每台一个 scrcpy -s 进程，最多 4 台（与前端 MAX_DEVICES 一致）。 */
export const MAX_SCRCPY_INSTANCES = 4;

export function createScrcpyManager({
  platform = process.platform,
  spawnImpl = spawn,
  execImpl = runRaw,
  stopTimeoutMs = 3_000,
  env = process.env,
} = {}) {
  // 多设备：每台手机一个 scrcpy 进程（scrcpy -s <serial>），按 serial 分键互不干扰。
  const children = new Map(); // serial -> {child, exited}
  // start/stop 串行队列：并发调用（双击投屏、start 与 stop 撞车）时若不排队，
  // 两个 start 会各 spawn 一个进程、后写的 child 覆盖先写的，stop 只能停掉
  // 一个，另一个泄漏成停不掉的投屏窗口。排队后后一个 start 会先停掉前一个。
  let queue = Promise.resolve();
  function enqueue(operation) {
    const run = queue.then(operation, operation);
    queue = run.catch(() => {});
    return run;
  }

  function running(serial) {
    if (serial) {
      const entry = children.get(serial);
      return Boolean(entry) && !entry.exited && entry.child.exitCode === null;
    }
    return [...children.keys()].some((key) => running(key));
  }

  /** 正在投屏的 serial 列表（前端多设备状态同步）。 */
  function runningSerials() {
    return [...children.keys()].filter((key) => running(key));
  }

  function waitExit(target, timeoutMs) {
    if (target.exitCode !== null || target.signalCode) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref?.();
      target.once("exit", () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  async function stopInternal(serial) {
    if (!serial) {
      // 不带 serial = 停全部（兼容旧调用与关服务收尾）。
      for (const key of [...children.keys()]) await stopInternal(key);
      return;
    }
    const entry = children.get(serial);
    if (!entry || entry.exited || entry.child.exitCode !== null) {
      children.delete(serial);
      return;
    }
    const target = entry.child;
    children.delete(serial);
    if (platform === "win32") {
      // 不带 /F：请求窗口关闭，scrcpy 收到后正常退出、录屏收尾。
      await execImpl("taskkill.exe", ["/PID", String(target.pid), "/T"], {
        timeoutMs: 2_000,
      }).catch(() => null);
    } else {
      target.kill("SIGTERM");
    }
    if (await waitExit(target, stopTimeoutMs)) return;
    // 超时强杀兜底。
    if (platform === "win32") {
      await execImpl("taskkill.exe", ["/F", "/T", "/PID", String(target.pid)], {
        timeoutMs: 2_000,
      }).catch(() => null);
    }
    target.kill("SIGKILL");
    await waitExit(target, 1_000);
  }

  /**
   * 启动 scrcpy。调用方须先用 runner.validateScrcpyStart 校验。
   * adbPath 给定时注入 ADB 环境变量，并把 adb 所在目录并入 PATH，
   * 让 scrcpy 能找到 adb（与 Windows 版行为一致）。
   * spawn 失败（文件不存在等）reject；进程随后自行退出不在此报错，
   * 前端用 /api/scrcpy/running 观察。
   */
  async function startInternal({ program, args, adbPath, serial }) {
    const key = serial || serialFromArgs(args) || "default";
    // 上限 4 台：新开第 5 台直接拒绝（人话）；已开的那台重启不占新名额。
    if (!running(key) && runningSerials().length >= MAX_SCRCPY_INSTANCES) {
      throw new Error(`最多同时投屏 ${MAX_SCRCPY_INSTANCES} 台，先停掉一台再开这台`);
    }
    await stopInternal(key);
    const childEnv = { ...env };
    if (adbPath) {
      childEnv.ADB = adbPath;
      const adbDir = path.dirname(adbPath);
      const delimiter = platform === "win32" ? ";" : ":";
      const oldPath = childEnv.PATH ?? childEnv.Path ?? "";
      childEnv.PATH = oldPath ? `${adbDir}${delimiter}${oldPath}` : adbDir;
    }
    const spawned = spawnImpl(program, args, {
      shell: false,
      windowsHide: true,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      env: childEnv,
    });
    // exit 监听在等 spawn 之前就挂上，进程启动后立刻退出也不会漏掉。
    spawned.once("exit", () => {
      const entry = children.get(key);
      if (entry && entry.child === spawned) entry.exited = true;
    });
    await new Promise((resolve, reject) => {
      spawned.once("error", (err) =>
        reject(new Error(`启动 scrcpy 失败：${err.message}`)),
      );
      spawned.once("spawn", resolve);
    });
    children.set(key, { child: spawned, exited: spawned.exitCode !== null });
    return { ok: true, serial: key };
  }

  return {
    start: (options) => enqueue(() => startInternal(options)),
    stop: (serial) => enqueue(() => stopInternal(serial)),
    running,
    runningSerials,
  };
}
