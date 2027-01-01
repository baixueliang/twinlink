/**
 * 外部命令执行与安全校验。
 *
 * 网页版后端能跑命令，所以这里是主要安全边界：
 * - 程序白名单：basename 必须是 adb/adb.exe/scrcpy/scrcpy.exe
 *   （或等于 tool-status 已解析出的工具路径——其文件名本就必须是工具名）；
 * - 禁止 shell：spawn 参数数组直传，绝不拼命令字符串；
 * - 手机路径白名单：参数里出现的 /sdcard/... 必须在 Download/DCIM/Pictures/Movies
 *   之下（或等于其一），含 .. 一律拒绝；裸 /sdcard 只允许 df 查容量；
 * - 本地路径白名单：adb push/install 的源文件须在上传临时目录或桌面/下载之下，
 *   adb pull 的目标须在桌面/下载/缓存之下，scrcpy --record 须在三目录之下；
 * - 超时 kill 子进程，输出设上限防内存被刷爆。
 */
import { spawn } from "node:child_process";
import { isUnderAny, uploadsDir } from "./dirs.mjs";
import { baseNameOf } from "./tools.mjs";

/** 校验失败（HTTP 400）。message 为中文，直接回给前端展示。 */
export class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = "ValidationError";
    this.statusCode = 400;
  }
}

/** 手机端允许访问的目录（与前端文件页/相册页的范围一致）。 */
export const PHONE_ALLOWED_DIRS = [
  "/sdcard/Download",
  "/sdcard/DCIM",
  "/sdcard/Pictures",
  "/sdcard/Movies",
];

const ALLOWED_PROGRAMS = new Set(["adb", "adb.exe", "scrcpy", "scrcpy.exe"]);

/** 程序是否在白名单内（basename 判断，或与已解析工具路径完全相等）。 */
export function programAllowed(program, extraAllowedPrograms = []) {
  if (typeof program !== "string" || !program.trim()) return false;
  if (extraAllowedPrograms.includes(program)) return true;
  return ALLOWED_PROGRAMS.has(baseNameOf(program).toLowerCase());
}

function assertProgram(program, allowedBasenames, extraAllowedPrograms, label) {
  const ok =
    typeof program === "string" &&
    program.trim() &&
    (allowedBasenames.includes(baseNameOf(program).toLowerCase()) ||
      extraAllowedPrograms.includes(program));
  if (!ok) {
    throw new ValidationError(`不允许运行该程序：${program ?? ""}（只允许 ${label}）`);
  }
}

function assertArgsArray(args) {
  if (!Array.isArray(args) || args.some((a) => typeof a !== "string")) {
    throw new ValidationError("args 必须是字符串数组");
  }
  if (args.length > 200) throw new ValidationError("args 太多");
  if (args.some((a) => a.includes("\u0000"))) {
    throw new ValidationError("args 包含非法字符");
  }
}

/* ---------------- 手机路径校验 ---------------- */

/**
 * 从一个参数里提取所有 /sdcard 路径。
 * 兼容前端的三种形态：裸路径、单引号包裹（含空格的文件名）、
 * stat 脚本里的 `'/sdcard/Download'/*`。
 */
export function extractPhonePaths(arg) {
  const found = [];
  // 先取引号内的完整路径（文件名可含空格）。
  const quotedRe = /'([^']*\/sdcard[^']*)'|"([^"]*\/sdcard[^"]*)"/g;
  let rest = arg;
  for (const m of arg.matchAll(quotedRe)) {
    const content = (m[1] ?? m[2] ?? "").trim();
    const start = content.indexOf("/sdcard");
    if (start >= 0) found.push(content.slice(start));
    rest = rest.replace(m[0], " ");
  }
  // 再找裸路径（到空白或引号为止）。
  for (const m of rest.matchAll(/\/sdcard(?:\/[^\s'"]*)?/g)) {
    found.push(m[0]);
  }
  return found.map(cleanPhonePath).filter(Boolean);
}

function cleanPhonePath(raw) {
  let p = raw.trim();
  // 去掉 glob 后缀与句读尾巴：/sdcard/Download/* -> /sdcard/Download
  p = p.replace(/\/\*$/, "").replace(/[),;]+$/, "");
  if (p.length > 1) p = p.replace(/\/+$/, "");
  return p;
}

/** 单个手机路径是否在白名单内。allowBareSdcard 仅供 df 查容量用。 */
export function phonePathAllowed(phonePath, { allowBareSdcard = false } = {}) {
  const p = cleanPhonePath(phonePath);
  if (p.split("/").includes("..")) return false;
  if (p === "/sdcard") return allowBareSdcard;
  return PHONE_ALLOWED_DIRS.some((dir) => p === dir || p.startsWith(`${dir}/`));
}

// 手机端敏感根目录：adb shell 里出现这些绝对路径一律拒绝（前端合法命令用不到）。
const DANGEROUS_PHONE_ROOT =
  /(?:^|[\s'";|&])(?:\/(?:data|system|etc|proc|sys|dev|vendor|product|apex|storage|mnt|root|sbin|bin|usr|var|cache|config|odm|oem)(?:\/[^\s'"]*)?)/;

/**
 * 校验所有参数里的手机路径。subcommand/shellCommand 用于判断 df 例外。
 * 抛 ValidationError 表示拒绝执行。
 */
export function validatePhonePaths(args, { allowBareSdcard = false } = {}) {
  for (const arg of args) {
    for (const phonePath of extractPhonePaths(arg)) {
      if (!phonePathAllowed(phonePath, { allowBareSdcard })) {
        throw new ValidationError(
          `手机路径不在允许范围内：${phonePath}（只允许 ${PHONE_ALLOWED_DIRS.join("、")} 之下）`,
        );
      }
    }
  }
}

/* ---------------- 本地路径校验 ---------------- */

function assertLocalPath(localPath, allowedDirs, label, platform) {
  if (typeof localPath !== "string" || !localPath.trim()) {
    throw new ValidationError(`${label}不能为空`);
  }
  if (!isUnderAny(localPath, allowedDirs, platform)) {
    throw new ValidationError(
      `${label}不在允许范围内：${localPath}（只允许桌面、下载、缓存目录之下，请用绝对路径）`,
    );
  }
}

/**
 * 解析 adb 子命令：跳过全局选项（-s 序列号、-H、-P、-t 等），
 * 返回 { sub, rest }，rest 为子命令之后的参数。
 */
export function parseAdbSubcommand(args) {
  const withValue = new Set(["-s", "-H", "-P", "-t", "-L"]);
  const flags = new Set(["-e", "-d", "-a"]);
  let i = 0;
  while (i < args.length) {
    const token = args[i];
    if (withValue.has(token)) {
      i += 2;
      continue;
    }
    if (flags.has(token)) {
      i += 1;
      continue;
    }
    break;
  }
  return { sub: args[i] ?? "", rest: args.slice(i + 1) };
}

/** 子命令参数里的位置参数（跳过 -x 选项；-- 表示其后全是位置参数）。 */
function positionals(rest) {
  const out = [];
  let afterDashDash = false;
  for (const token of rest) {
    if (!afterDashDash && token === "--") {
      afterDashDash = true;
      continue;
    }
    if (!afterDashDash && token.startsWith("-") && token !== "-") continue;
    out.push(token);
  }
  return out;
}

function validateAdbArgs(args, dirs, platform) {
  const { sub, rest } = parseAdbSubcommand(args);
  const allowBareSdcard = sub === "shell" && rest[0] === "df";
  validatePhonePaths(args, { allowBareSdcard });

  // adb shell 里：手机系统路径与相对穿越（rm -rf ../../...）拒绝；URL 参数除外。
  // 只查 shell 参数——push/pull 的本地路径（如 macOS 缓存 /var/folders/...）
  // 由下面的本地白名单校验，不能被这条规则误杀。
  if (sub === "shell") {
    for (const arg of rest) {
      if (DANGEROUS_PHONE_ROOT.test(arg)) {
        throw new ValidationError(`参数包含不允许的手机系统路径：${arg}`);
      }
      if (arg.includes("://")) continue;
      if (/(?:^|[\s'"/])\.\.(?:\/|[\s'"]|$)/.test(arg)) {
        throw new ValidationError(`参数包含不允许的相对路径穿越：${arg}`);
      }
    }
  }

  const pos = positionals(rest);
  if (sub === "push") {
    if (pos.length < 2) {
      throw new ValidationError("adb push 需要本地源文件和手机目标目录");
    }
    const sources = pos.slice(0, -1);
    const dest = pos[pos.length - 1];
    for (const source of sources) {
      assertLocalPath(
        source,
        [uploadsDir(dirs, platform), dirs.downloads, dirs.desktop],
        "adb push 的本地源文件",
        platform,
      );
    }
    if (!extractPhonePaths(dest).length) {
      throw new ValidationError(`adb push 的手机目标不在允许范围内：${dest}`);
    }
  } else if (sub === "pull") {
    if (pos.length < 2) {
      throw new ValidationError("adb pull 必须指定本地目标目录（桌面、下载或缓存之下）");
    }
    if (!extractPhonePaths(pos[0]).length) {
      throw new ValidationError(`adb pull 的手机源路径不在允许范围内：${pos[0]}`);
    }
    assertLocalPath(
      pos[1],
      [dirs.desktop, dirs.downloads, dirs.cache],
      "adb pull 的本地目标",
      platform,
    );
  } else if (sub === "install" || sub === "install-multiple") {
    if (pos.length < 1) throw new ValidationError("adb install 需要 APK 路径");
    for (const source of pos) {
      assertLocalPath(
        source,
        [uploadsDir(dirs, platform), dirs.downloads, dirs.desktop],
        "adb install 的 APK 文件",
        platform,
      );
    }
  }
}

function validateScrcpyArgs(args, dirs, platform) {
  validatePhonePaths(args);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    let recordPath = null;
    if (arg === "--record" || arg === "-r") recordPath = args[i + 1] ?? "";
    else if (arg.startsWith("--record=")) recordPath = arg.slice("--record=".length);
    if (recordPath !== null) {
      assertLocalPath(
        recordPath,
        [dirs.desktop, dirs.downloads, dirs.cache],
        "scrcpy 录屏文件",
        platform,
      );
    }
  }
}

/** 校验一次 /api/run 请求（程序 + 参数）。通过则无返回值，拒绝抛 ValidationError。 */
export function validateRunRequest(
  { program, args },
  { dirs, platform = process.platform, extraAllowedPrograms = [] } = {},
) {
  assertProgram(
    program,
    ["adb", "adb.exe", "scrcpy", "scrcpy.exe"],
    extraAllowedPrograms,
    "adb / scrcpy",
  );
  assertArgsArray(args);
  const base = baseNameOf(program).toLowerCase();
  if (base.startsWith("adb")) validateAdbArgs(args, dirs, platform);
  else validateScrcpyArgs(args, dirs, platform);
}

/** 校验 /api/scrcpy/start 请求：程序必须是 scrcpy，adbPath 若给必须是 adb。 */
export function validateScrcpyStart(
  { program, args, adbPath },
  { dirs, platform = process.platform, extraAllowedPrograms = [] } = {},
) {
  assertProgram(program, ["scrcpy", "scrcpy.exe"], extraAllowedPrograms, "scrcpy");
  assertArgsArray(args);
  validateScrcpyArgs(args, dirs, platform);
  if (adbPath !== null && adbPath !== undefined && adbPath !== "") {
    assertProgram(adbPath, ["adb", "adb.exe"], extraAllowedPrograms, "adb");
  }
}

/* ---------------- 执行 ---------------- */

const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

/**
 * 命令输出解码：优先 UTF-8；Windows 中文系统 ipconfig/route/reg 输出是
 * GBK，UTF-8 硬解会出一堆替换字符（真机探针网卡名乱码），此时回退 GBK。
 */
export function decodeOutput(buf) {
  const text = buf.toString("utf8");
  if (!text.includes("\uFFFD")) return text;
  try {
    return new TextDecoder("gbk").decode(buf);
  } catch {
    return text;
  }
}


/**
 * 内部执行器（不做白名单校验，只供后端自己的 networksetup/reg/taskkill 等调用，
 * 以及 runCommand 校验通过后调用）。禁止 shell，超时 kill。
 * 成功 resolve { code, stdout, stderr }（非零退出码也 resolve）；
 * 启动失败 reject Error，超时 reject 带 code="ETIMEOUT" 的 Error。
 */
export function runRaw(program, args, { timeoutMs = 30_000, env, cwd } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(program, args, {
        shell: false,
        windowsHide: true,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        env,
        cwd,
      });
    } catch (err) {
      reject(new Error(`启动 ${program} 失败：${err.message}`));
      return;
    }
    const outChunks = [];
    const errChunks = [];
    let outBytes = 0;
    let errBytes = 0;
    // 按剩余容量切片，保证保留的输出严格不超过上限（整块判断会超一块）。
    child.stdout.on("data", (chunk) => {
      if (outBytes < MAX_OUTPUT_BYTES) {
        outChunks.push(chunk.subarray(0, MAX_OUTPUT_BYTES - outBytes));
      }
      outBytes += chunk.length;
    });
    child.stderr.on("data", (chunk) => {
      if (errBytes < MAX_OUTPUT_BYTES) {
        errChunks.push(chunk.subarray(0, MAX_OUTPUT_BYTES - errBytes));
      }
      errBytes += chunk.length;
    });

    let timedOut = false;
    let killTimer = null;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 500);
      killTimer.unref?.();
    }, timeoutMs);
    timer.unref?.();

    child.on("error", (err) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      reject(new Error(`启动 ${program} 失败：${err.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (timedOut) {
        const err = new Error(
          `命令超时（${Math.round(timeoutMs / 1000)} 秒）：${program} ${args.join(" ")}`,
        );
        err.code = "ETIMEOUT";
        reject(err);
        return;
      }
      resolve({
        code: code ?? -1,
        stdout: decodeOutput(Buffer.concat(outChunks)),
        stderr: decodeOutput(Buffer.concat(errChunks)),
      });
    });
  });
}

/** POST /api/run 的实现：校验后执行，超时钳制在 1 秒到 10 分钟（与 Windows 版一致）。 */
export async function runCommand(
  { program, args, timeoutMs },
  { dirs, platform = process.platform, extraAllowedPrograms = [], env } = {},
) {
  validateRunRequest(
    { program, args },
    { dirs, platform, extraAllowedPrograms },
  );
  const requested = Number.isFinite(timeoutMs) ? timeoutMs : 30_000;
  const clamped = Math.min(600_000, Math.max(1_000, Math.round(requested)));
  return runRaw(program, args, { timeoutMs: clamped, env });
}
