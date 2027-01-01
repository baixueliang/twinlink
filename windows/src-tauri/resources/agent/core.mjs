/**
 * TwinLink Agent 协议核心（零依赖，Node >= 18）。
 *
 * 定位：不是「复制一段指令让 AI 提问」，而是给 Agent 一套可直接调用的
 * 本地协议——HTTP API（server.mjs，127.0.0.1:49323）、CLI（twinlink.mjs）、
 * MCP（mcp.mjs）三层共用本文件逻辑，底层经 adb 操作手机。
 *
 * 拟人化默认开（协议层强制，Agent 不用自己记得）：
 *   - tap 实际落点在请求坐标 ±8px 内随机偏移；
 *   - swipe 走二次贝塞尔曲线多段变速（input motionevent，失败回退单段 swipe）；
 *   - 每个动作前随机停顿 300–1200ms。
 *   请求带 humanize:false 可关闭（仅调试/精确点击时用）。
 *
 * 危险操作确认（返回 409 confirmation_required，带 confirm:true 才执行）：
 *   - input 文本 / open-app 目标命中支付·删除·发布类关键词；
 *   - file-push 覆盖手机上已存在文件、file-pull 覆盖电脑上已存在文件；
 *   - key power 长按（longPress:true 或 durationMs>=800）。
 *   tap/swipe 是裸坐标，协议层无法判断点了什么，不做关键词闸门——
 *   Agent 必须先 screenshot 看清画面再点（见 docs/agent-protocol.md）。
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const AGENT_HOST = "127.0.0.1";
export const AGENT_PORT = 49323;
export const AGENT_BASE = `http://${AGENT_HOST}:${AGENT_PORT}/agent/v1`;
export const PROTOCOL_VERSION = 1;

export const KEY_CODES = {
  back: 4,
  home: 3,
  recents: 187,
  power: 26,
  "volume-up": 24,
  "volume-down": 25,
};

/** 危险关键词（中英）：命中即要求 confirm:true。 */
export const DANGER_KEYWORDS = [
  // 支付类
  "支付", "付款", "转账", "红包", "提现", "充值", "下单", "购买",
  "alipay", "pay", "payment", "checkout", "transfer",
  // 删除类
  "删除", "清空", "卸载", "格式化", "恢复出厂",
  "delete", "remove", "uninstall", "format", "erase",
  // 发布/发送类
  "发布", "发表", "投稿", "发送", "群发",
  "publish", "post", "send",
];

export class AgentError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

const badRequest = (message) => new AgentError(400, "bad_request", message);

/* ---------------- token（本地生成持久化，文件权限 600） ---------------- */

export function defaultTokenFile(env = process.env) {
  if (env.TWINLINK_AGENT_TOKEN_FILE) return env.TWINLINK_AGENT_TOKEN_FILE;
  return path.join(os.homedir(), ".twinlink", "agent-token");
}

export function defaultNotificationsFile(env = process.env) {
  if (env.TWINLINK_AGENT_NOTIFICATIONS_FILE) {
    return env.TWINLINK_AGENT_NOTIFICATIONS_FILE;
  }
  return path.join(os.homedir(), ".twinlink", "notifications.json");
}

/** 读已有 token；没有/为空则生成 32 字节 hex 并以 600 落盘。 */
export function loadOrCreateToken(file = defaultTokenFile()) {
  try {
    const existing = fs.readFileSync(file, "utf8").trim();
    if (existing) return existing;
  } catch {
    // 不存在就生成
  }
  return resetToken(file);
}

/** 重新生成 token（旧 token 立即失效），文件权限 600、目录 700。 */
export function resetToken(file = defaultTokenFile()) {
  const token = crypto.randomBytes(32).toString("hex");
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${token}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Windows 无 POSIX 权限位，靠用户目录 ACL
  }
  return token;
}

/** 常量时间比较（先哈希再比）。 */
export function tokenMatches(provided, expected) {
  if (typeof provided !== "string" || typeof expected !== "string") return false;
  if (!provided || !expected) return false;
  const a = crypto.createHash("sha256").update(provided).digest();
  const b = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

/* ---------------- adb 路径解析 ---------------- */

/**
 * 优先级：显式配置 > TWINLINK_AGENT_ADB / TWINLINK_ADB 环境变量 >
 * 随包 tools/adb（与 agent/ 同级，装一个 App 就能用）>
 * macOS /opt/homebrew/bin/adb > PATH 查找。找不到返回 null。
 */
export function resolveAdbPath({
  configured = null,
  env = process.env,
  platform = process.platform,
  exists = (p) => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  },
} = {}) {
  const candidates = [configured, env.TWINLINK_AGENT_ADB, env.TWINLINK_ADB];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim() && exists(c.trim())) return c.trim();
  }
  const bundledName = platform === "win32" ? "adb.exe" : "adb";
  const bundled = path.join(
    path.dirname(fileURLToPath(import.meta.url)), "..", "tools", bundledName);
  if (exists(bundled)) return bundled;
  if (platform === "darwin" && exists("/opt/homebrew/bin/adb")) {
    return "/opt/homebrew/bin/adb";
  }
  const name = platform === "win32" ? "adb.exe" : "adb";
  const delimiter = platform === "win32" ? ";" : ":";
  for (const dir of String(env.PATH ?? env.Path ?? "").split(delimiter)) {
    const d = dir.trim().replace(/^"|"$/g, "");
    if (!d) continue;
    const candidate = path.join(d, name);
    if (exists(candidate)) return candidate;
  }
  return null;
}

/** 默认 adb 执行器：spawn 参数数组（无 shell），返回 {code, stdout:Buffer, stderr}。 */
export function spawnRunner(adbPath) {
  return (args, { timeoutMs = 30_000 } = {}) =>
    new Promise((resolve, reject) => {
      const child = spawn(adbPath, args, { shell: false, windowsHide: true });
      const out = [];
      const err = [];
      let total = 0;
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new AgentError(504, "adb_timeout", `adb 命令超时：${args.join(" ")}`));
      }, timeoutMs);
      child.stdout.on("data", (d) => {
        total += d.length;
        if (total <= 64 * 1024 * 1024) out.push(d);
      });
      child.stderr.on("data", (d) => err.push(d));
      child.once("error", (e) => {
        clearTimeout(timer);
        reject(
          new AgentError(503, "adb_missing", `adb 执行失败（${adbPath}）：${e.message}`),
        );
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        resolve({
          code: code ?? 1,
          stdout: Buffer.concat(out),
          stderr: Buffer.concat(err).toString("utf8"),
        });
      });
    });
}

/* ---------------- 拟人化（纯函数，rng 可注入） ---------------- */

/** tap 落点偏移：每轴 ±8px 均匀随机，不小于 0。 */
export function jitterPoint(x, y, rng = Math.random) {
  const dx = Math.round((rng() * 2 - 1) * 8);
  const dy = Math.round((rng() * 2 - 1) * 8);
  return { x: Math.max(0, x + dx), y: Math.max(0, y + dy), dx, dy };
}

/** 动作前停顿：300–1200ms。 */
export function pauseMs(rng = Math.random) {
  return Math.round(300 + rng() * 900);
}

/**
 * swipe 曲线点：二次贝塞尔，控制点沿垂直方向随机偏移（距离 8%、上限 40px），
 * 时间轴 easeInOut 变速。返回 [{x,y,t}]，t 为 0..1 的归一化时刻。
 */
export function swipeCurve(x1, y1, x2, y2, rng = Math.random, segments = 10) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const dist = Math.hypot(dx, dy) || 1;
  const bend = Math.min(40, dist * 0.08) * (rng() * 2 - 1);
  const cx = (x1 + x2) / 2 + (-dy / dist) * bend;
  const cy = (y1 + y2) / 2 + (dx / dist) * bend;
  const points = [];
  for (let i = 0; i <= segments; i++) {
    const u = i / segments;
    // easeInOutCubic 变速：起步慢、中段快、收尾慢
    const e = u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2;
    const a = (1 - e) * (1 - e);
    const b = 2 * (1 - e) * e;
    const c = e * e;
    points.push({
      x: Math.round(a * x1 + b * cx + c * x2),
      y: Math.round(a * y1 + b * cy + c * y2),
      t: u,
    });
  }
  points[0] = { x: x1, y: y1, t: 0 };
  points[points.length - 1] = { x: x2, y: y2, t: 1 };
  return points;
}

/* ---------------- 危险判定（纯函数） ---------------- */

/** 文本是否命中危险关键词，返回命中的词表。英文词按词边界匹配防误伤（如 "postman"）。 */
export function matchDangerKeywords(text) {
  if (typeof text !== "string" || !text) return [];
  const lower = text.toLowerCase();
  const hits = [];
  // alipay 出现在包名 com.eg.android.AlipayGphone 中间，按子串匹配；
  // 其余英文词按词边界，防 postman/payday 误伤。
  const substringKeywords = new Set(["alipay"]);
  for (const kw of DANGER_KEYWORDS) {
    if (substringKeywords.has(kw)) {
      if (lower.includes(kw)) hits.push(kw);
    } else if (/^[a-z]+$/.test(kw)) {
      if (new RegExp(`(^|[^a-z])${kw}([^a-z]|$)`).test(lower)) hits.push(kw);
    } else if (lower.includes(kw)) {
      hits.push(kw);
    }
  }
  return hits;
}

/**
 * 危险判定：返回 {dangerous, reasons[]}。
 * file-push/file-pull 的覆盖判定需要查存在性，由 service 补充 reason。
 */
export function assessDanger(action, params = {}) {
  const reasons = [];
  if (action === "input") {
    const hits = matchDangerKeywords(params.text);
    if (hits.length) reasons.push(`输入文本命中危险关键词：${hits.join("、")}`);
  }
  if (action === "open-app") {
    const hits = [
      ...matchDangerKeywords(params.package ?? ""),
      ...matchDangerKeywords(params.name ?? ""),
    ];
    if (hits.length) reasons.push(`打开目标命中危险关键词：${[...new Set(hits)].join("、")}`);
  }
  if (action === "key" && params.key === "power") {
    if (params.longPress === true || (params.durationMs ?? 0) >= 800) {
      reasons.push("电源键长按（可能弹出关机/重启菜单）");
    }
  }
  return { dangerous: reasons.length > 0, reasons };
}

function confirmationRequired(action, reasons) {
  return new AgentError(
    409,
    "confirmation_required",
    `危险操作需要确认：${reasons.join("；")}。请先向用户确认，确认后带 confirm:true 重发。`,
    { action, reasons },
  );
}

/* ---------------- 参数校验 ---------------- */

function requireInt(body, field, { min = 0, max = 100_000 } = {}) {
  const v = body?.[field];
  if (!Number.isInteger(v) || v < min || v > max) {
    throw badRequest(`${field} 必须是 ${min}–${max} 的整数`);
  }
  return v;
}

function optionalInt(body, field, fallback, { min = 0, max = 100_000 } = {}) {
  if (body?.[field] === undefined || body?.[field] === null) return fallback;
  return requireInt(body, field, { min, max });
}

function requireString(body, field, { maxLength = 10_000 } = {}) {
  const v = body?.[field];
  if (typeof v !== "string" || !v.trim()) throw badRequest(`${field} 不能为空`);
  if (v.length > maxLength) throw badRequest(`${field} 太长（上限 ${maxLength} 字）`);
  return v;
}

/** 手机路径：只允许 /sdcard 之下、禁 ..（防误删系统目录）。 */
export function validatePhonePath(p) {
  if (typeof p !== "string" || !p.startsWith("/sdcard/") || p.includes("..") || p.includes("\0")) {
    throw badRequest("phonePath 必须是 /sdcard/ 之下的路径（不含 ..）");
  }
  return p;
}

/** adb shell input text 转义：空格 %s，shell 特殊字符反斜杠转义。 */
export function escapeInputText(text) {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/ /g, "%s")
    .replace(/([&|;<>()$`"'*?~#[\]{}!])/g, "\\$1");
}

export function hasNonAscii(text) {
  return /[^\x20-\x7E]/.test(text);
}

/** 解析 `adb devices -l` 输出。 */
export function parseDevices(text) {
  const devices = [];
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^(\S+)\s+(device|offline|unauthorized|recovery|sideload|bootloader)\b(.*)$/.exec(
      line.trim(),
    );
    if (!m) continue;
    const model = /model:(\S+)/.exec(m[3])?.[1] ?? null;
    devices.push({ serial: m[1], state: m[2], model });
  }
  return devices;
}

/** 常用应用名 -> 包名（open-app 传 name 时先查这里，再查已装包名包含匹配）。 */
export const KNOWN_APPS = {
  微信: "com.tencent.mm",
  支付宝: "com.eg.android.AlipayGphone",
  淘宝: "com.taobao.taobao",
  京东: "com.jingdong.app.mall",
  抖音: "com.ss.android.ugc.aweme",
  小红书: "com.xingin.xhs",
  今日头条: "com.ss.android.article.news",
  头条: "com.ss.android.article.news",
  视频号: "com.tencent.mm",
  qq: "com.tencent.mobileqq",
  设置: "com.android.settings",
  相机: "com.android.camera",
  相册: "com.android.gallery3d",
  浏览器: "com.android.chrome",
  chrome: "com.android.chrome",
  地图: "com.autonavi.minimap",
  高德地图: "com.autonavi.minimap",
  美团: "com.sankuai.meituan",
  拼多多: "com.xunmeng.pinduoduo",
  bilibili: "tv.danmaku.bili",
  b站: "tv.danmaku.bili",
};

/* ---------------- 服务 ---------------- */

/**
 * 创建 Agent 服务。options 可注入 runner/rng/sleep/notificationsProvider 便于单测。
 * handle(method, pathname, body) -> {status, json} 或 {status, binary, contentType}
 * 抛 AgentError 表示错误响应（HTTP 层/MCP/CLI 各自格式化）。
 */
export function createAgentService(options = {}) {
  const env = options.env ?? process.env;
  const adbPath =
    options.adbPath !== undefined ? options.adbPath : resolveAdbPath({ env });
  const runner = options.runner ?? (adbPath ? spawnRunner(adbPath) : null);
  const rng = options.rng ?? Math.random;
  const sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const defaultSerial =
    options.serial ?? env.TWINLINK_SERIAL ?? env.ANDROID_SERIAL ?? null;
  const notificationsProvider =
    options.notificationsProvider ?? (() => readNotificationsCache(env));

  function requireAdb() {
    if (!runner) {
      throw new AgentError(
        503,
        "adb_missing",
        "没找到 adb：装 Android platform-tools，或设 TWINLINK_ADB 指向 adb 路径。",
      );
    }
    return runner;
  }

  async function listDevices() {
    const run = requireAdb();
    const { code, stdout, stderr } = await run(["devices", "-l"]);
    if (code !== 0) {
      throw new AgentError(502, "adb_error", `adb devices 失败：${stderr.trim()}`);
    }
    return parseDevices(stdout.toString("utf8"));
  }

  /** 选设备：显式 serial 优先；否则第一台 state=device。没有在线设备抛 503。 */
  async function resolveSerial(body = {}) {
    const wanted =
      typeof body.serial === "string" && body.serial ? body.serial : defaultSerial;
    const devices = await listDevices();
    if (wanted) {
      const found = devices.find((d) => d.serial === wanted);
      if (!found || found.state !== "device") {
        throw new AgentError(
          503,
          "device_offline",
          `设备 ${wanted} 不在线（状态 ${found?.state ?? "未发现"}）：开无线调试同 Wi-Fi 或插 USB 后重试。`,
        );
      }
      return wanted;
    }
    const online = devices.filter((d) => d.state === "device");
    if (!online.length) {
      throw new AgentError(
        503,
        "device_offline",
        "没有在线设备：手机开无线调试与电脑同 Wi-Fi，或插 USB 后重试（先调 device-info 看状态）。",
      );
    }
    return online[0].serial;
  }

  async function shell(serial, args, opts) {
    const run = requireAdb();
    const result = await run(["-s", serial, "shell", ...args], opts);
    if (result.code !== 0) {
      throw new AgentError(
        502,
        "adb_error",
        `adb shell ${args.join(" ")} 失败：${(result.stderr || result.stdout.toString("utf8")).trim()}`,
      );
    }
    return result;
  }

  /** 拟人化停顿；humanize:false 时 0。返回实际停顿 ms。 */
  async function humanPause(body) {
    if (body?.humanize === false) return 0;
    const ms = pauseMs(rng);
    await sleep(ms);
    return ms;
  }

  function guardDanger(action, body, extraReasons = []) {
    const { reasons } = assessDanger(action, body);
    const all = [...reasons, ...extraReasons];
    if (all.length && body?.confirm !== true) {
      throw confirmationRequired(action, all);
    }
    return all;
  }

  async function deviceInfo(body = {}) {
    const devices = await listDevices();
    const online = devices.filter((d) => d.state === "device");
    const wanted =
      typeof body.serial === "string" && body.serial ? body.serial : defaultSerial;
    const target = wanted
      ? devices.find((d) => d.serial === wanted && d.state === "device")
      : online[0];
    const base = {
      ok: true,
      protocolVersion: PROTOCOL_VERSION,
      adbPath,
      connected: Boolean(target),
      serial: target?.serial ?? null,
      devices,
    };
    if (!target) {
      return {
        ...base,
        note: "没有在线设备：手机开无线调试与电脑同 Wi-Fi，或插 USB；unauthorized 表示要在手机上点允许调试。",
      };
    }
    const serial = target.serial;
    const prop = async (name) =>
      (await shell(serial, ["getprop", name])).stdout.toString("utf8").trim() || null;
    const [model, manufacturer, androidVersion, sdk, wmSize, wmDensity, battery] =
      await Promise.all([
        prop("ro.product.model"),
        prop("ro.product.manufacturer"),
        prop("ro.build.version.release"),
        prop("ro.build.version.sdk"),
        shell(serial, ["wm", "size"]).then((r) => r.stdout.toString("utf8")),
        shell(serial, ["wm", "density"]).then((r) => r.stdout.toString("utf8")),
        shell(serial, ["dumpsys", "battery"]).then((r) => r.stdout.toString("utf8")),
      ]);
    const sizeMatch = /(\d+)x(\d+)/.exec(wmSize);
    const densityMatch = /density:\s*(\d+)/i.exec(wmDensity);
    const levelMatch = /level:\s*(\d+)/.exec(battery);
    return {
      ...base,
      device: {
        model: model ?? target.model,
        manufacturer,
        androidVersion,
        sdk: sdk ? Number(sdk) : null,
        screen: sizeMatch
          ? {
              width: Number(sizeMatch[1]),
              height: Number(sizeMatch[2]),
              density: densityMatch ? Number(densityMatch[1]) : null,
            }
          : null,
        batteryLevel: levelMatch ? Number(levelMatch[1]) : null,
      },
    };
  }

  async function tap(body) {
    const x = requireInt(body, "x", { max: 20_000 });
    const y = requireInt(body, "y", { max: 20_000 });
    const serial = await resolveSerial(body);
    const pausedMs = await humanPause(body);
    const humanized = body.humanize !== false;
    const actual = humanized ? jitterPoint(x, y, rng) : { x, y, dx: 0, dy: 0 };
    await shell(serial, ["input", "tap", String(actual.x), String(actual.y)]);
    return {
      ok: true, action: "tap", serial,
      requested: { x, y }, actual: { x: actual.x, y: actual.y },
      humanized, pausedMs,
    };
  }

  async function swipe(body) {
    const x1 = requireInt(body, "x1", { max: 20_000 });
    const y1 = requireInt(body, "y1", { max: 20_000 });
    const x2 = requireInt(body, "x2", { max: 20_000 });
    const y2 = requireInt(body, "y2", { max: 20_000 });
    const durationMs = optionalInt(body, "durationMs", 350, { min: 50, max: 10_000 });
    const serial = await resolveSerial(body);
    const pausedMs = await humanPause(body);
    const humanized = body.humanize !== false;
    let method = "swipe";
    let points = null;
    if (humanized) {
      points = swipeCurve(x1, y1, x2, y2, rng);
      // 曲线多段变速：input motionevent DOWN/MOVE…/UP（Android 12+）。
      const run = requireAdb();
      const down = await run([
        "-s", serial, "shell", "input", "motionevent", "DOWN",
        String(points[0].x), String(points[0].y),
      ]);
      if (down.code === 0) {
        method = "motionevent-curve";
        let prevT = 0;
        for (const p of points.slice(1, -1)) {
          await sleep(Math.max(0, Math.round((p.t - prevT) * durationMs)));
          prevT = p.t;
          await run([
            "-s", serial, "shell", "input", "motionevent", "MOVE",
            String(p.x), String(p.y),
          ]);
        }
        await sleep(Math.max(0, Math.round((1 - prevT) * durationMs)));
        const last = points[points.length - 1];
        await run([
          "-s", serial, "shell", "input", "motionevent", "UP",
          String(last.x), String(last.y),
        ]);
      } else {
        // 老机型不支持 motionevent：回退单段 swipe（时长带随机抖动）。
        const jittered = Math.round(durationMs * (0.85 + rng() * 0.3));
        await shell(serial, [
          "input", "swipe", String(x1), String(y1), String(x2), String(y2),
          String(jittered),
        ]);
        method = "swipe-fallback";
      }
    } else {
      await shell(serial, [
        "input", "swipe", String(x1), String(y1), String(x2), String(y2),
        String(durationMs),
      ]);
    }
    return {
      ok: true, action: "swipe", serial,
      from: { x: x1, y: y1 }, to: { x: x2, y: y2 },
      durationMs, humanized, pausedMs, method,
      ...(points ? { curvePoints: points.length } : {}),
    };
  }

  async function input(body) {
    const text = requireString(body, "text", { maxLength: 2000 });
    guardDanger("input", body);
    const serial = await resolveSerial(body);
    const pausedMs = await humanPause(body);
    await shell(serial, ["input", "text", escapeInputText(text)]);
    const result = {
      ok: true, action: "input", serial, text, pausedMs,
      humanized: body.humanize !== false,
    };
    if (hasNonAscii(text)) {
      result.warning =
        "含非 ASCII 字符：部分机型 adb input text 会丢弃中文，请截图确认是否输入成功；失败可改走伴侣剪贴板同步后长按粘贴。";
    }
    return result;
  }

  async function key(body) {
    const name = requireString(body, "key", { maxLength: 32 });
    const code = KEY_CODES[name];
    if (!code) {
      throw badRequest(`key 必须是 ${Object.keys(KEY_CODES).join("|")} 之一`);
    }
    const durationMs = optionalInt(body, "durationMs", 0, { max: 10_000 });
    guardDanger("key", { ...body, durationMs });
    const serial = await resolveSerial(body);
    const pausedMs = await humanPause(body);
    const longPress = body.longPress === true || durationMs >= 800;
    const args = ["input", "keyevent"];
    if (longPress) args.push("--longpress");
    args.push(String(code));
    await shell(serial, args);
    return { ok: true, action: "key", serial, key: name, code, longPress, pausedMs };
  }

  async function screenshot(body = {}) {
    const serial = await resolveSerial(body);
    const run = requireAdb();
    const { code, stdout, stderr } = await run(
      ["-s", serial, "exec-out", "screencap", "-p"],
      { timeoutMs: 30_000 },
    );
    const isPng =
      stdout.length > 8 &&
      stdout[0] === 0x89 && stdout[1] === 0x50 && stdout[2] === 0x4e && stdout[3] === 0x47;
    if (code !== 0 || !isPng) {
      throw new AgentError(
        502,
        "screenshot_failed",
        `截图失败（${stderr.trim() || "返回的不是 PNG，锁屏/息屏时可能截不到"}）`,
      );
    }
    return { serial, png: stdout };
  }

  async function openApp(body) {
    const pkgInput = typeof body.package === "string" ? body.package.trim() : "";
    const nameInput = typeof body.name === "string" ? body.name.trim() : "";
    if (!pkgInput && !nameInput) throw badRequest("package 或 name 至少给一个");
    guardDanger("open-app", body);
    const serial = await resolveSerial(body);
    let pkg = pkgInput;
    if (!pkg) {
      pkg = KNOWN_APPS[nameInput] ?? KNOWN_APPS[nameInput.toLowerCase()] ?? "";
      if (!pkg) {
        // 已装包名包含匹配（如 name=mm 命中 com.tencent.mm）
        const listed = await shell(serial, ["pm", "list", "packages"]);
        const all = listed.stdout
          .toString("utf8")
          .split(/\r?\n/)
          .map((l) => l.replace(/^package:/, "").trim())
          .filter(Boolean);
        const needle = nameInput.toLowerCase();
        const hits = all.filter((p) => p.toLowerCase().includes(needle));
        if (hits.length === 1) pkg = hits[0];
        else if (hits.length > 1) {
          throw new AgentError(
            400, "ambiguous_app",
            `name「${nameInput}」命中多个包名，请改传 package：${hits.slice(0, 10).join(", ")}`,
          );
        } else {
          throw new AgentError(
            404, "app_not_found",
            `没找到应用「${nameInput}」：传 package 包名，或先确认已安装。`,
          );
        }
      }
    }
    if (!/^[a-zA-Z][\w]*(\.[\w]+)+$/.test(pkg)) {
      throw badRequest(`package 不像合法包名：${pkg}`);
    }
    const pausedMs = await humanPause(body);
    const result = await shell(serial, [
      "monkey", "-p", pkg, "-c", "android.intent.category.LAUNCHER", "1",
    ]);
    const out = result.stdout.toString("utf8");
    if (/No activities found|monkey aborted/i.test(out)) {
      throw new AgentError(404, "app_not_found", `包名 ${pkg} 没有可启动入口（未安装？）`);
    }
    return {
      ok: true, action: "open-app", serial, package: pkg,
      ...(nameInput ? { name: nameInput } : {}), pausedMs,
    };
  }

  async function phoneFileExists(serial, phonePath) {
    const run = requireAdb();
    const { code } = await run([
      "-s", serial, "shell", "test", "-e", `'${phonePath.replace(/'/g, `'\\''`)}'`,
    ]);
    return code === 0;
  }

  async function filePush(body) {
    const localPath = requireString(body, "localPath", { maxLength: 4096 });
    const phonePath = validatePhonePath(requireString(body, "phonePath", { maxLength: 4096 }));
    let stat;
    try {
      stat = fs.statSync(localPath);
    } catch {
      throw new AgentError(404, "local_file_not_found", `本地文件不存在：${localPath}`);
    }
    if (!stat.isFile()) throw badRequest(`localPath 不是文件：${localPath}`);
    const serial = await resolveSerial(body);
    const exists = await phoneFileExists(serial, phonePath);
    guardDanger("file-push", body, exists ? [`手机上已存在 ${phonePath}，push 会覆盖`] : []);
    const run = requireAdb();
    const { code, stdout, stderr } = await run(
      ["-s", serial, "push", localPath, phonePath],
      { timeoutMs: 300_000 },
    );
    if (code !== 0) {
      throw new AgentError(502, "adb_error", `push 失败：${(stderr || stdout.toString("utf8")).trim()}`);
    }
    return {
      ok: true, action: "file-push", serial, localPath, phonePath,
      size: stat.size, overwrote: exists,
    };
  }

  async function filePull(body) {
    const phonePath = validatePhonePath(requireString(body, "phonePath", { maxLength: 4096 }));
    const localPath = requireString(body, "localPath", { maxLength: 4096 });
    const parent = path.dirname(path.resolve(localPath));
    if (!fs.existsSync(parent)) {
      throw new AgentError(400, "bad_request", `本地目标目录不存在：${parent}`);
    }
    const serial = await resolveSerial(body);
    if (!(await phoneFileExists(serial, phonePath))) {
      throw new AgentError(404, "phone_file_not_found", `手机上没有这个文件：${phonePath}`);
    }
    const exists = fs.existsSync(localPath);
    guardDanger("file-pull", body, exists ? [`电脑上已存在 ${localPath}，pull 会覆盖`] : []);
    const run = requireAdb();
    const { code, stdout, stderr } = await run(
      ["-s", serial, "pull", phonePath, localPath],
      { timeoutMs: 300_000 },
    );
    if (code !== 0) {
      throw new AgentError(502, "adb_error", `pull 失败：${(stderr || stdout.toString("utf8")).trim()}`);
    }
    const size = fs.existsSync(localPath) ? fs.statSync(localPath).size : null;
    return {
      ok: true, action: "file-pull", serial, phonePath, localPath,
      size, overwrote: exists,
    };
  }

  async function notifications() {
    const provided = await notificationsProvider();
    const list = Array.isArray(provided) ? provided : (provided?.notifications ?? []);
    const note = Array.isArray(provided) ? undefined : provided?.note;
    return {
      ok: true,
      notifications: list,
      ...(note ? { note } : {}),
      ...(list.length === 0 && !note
        ? { note: "暂无通知记录：手机与电脑伴侣配对并开启通知同步后，通知会出现在这里。" }
        : {}),
    };
  }

  /** 路由分发。返回 {status, json} 或截图 {status, binary, contentType, serial}。 */
  async function handle(method, pathname, body = {}) {
    const route = `${method} ${pathname}`;
    switch (route) {
      case "GET /agent/v1/health":
      case "GET /agent/v1/status":
        return {
          status: 200,
          json: {
            ok: true, running: true, protocolVersion: PROTOCOL_VERSION,
            host: AGENT_HOST, port: Number(env.TWINLINK_AGENT_PORT ?? AGENT_PORT), adbPath,
          },
        };
      case "GET /agent/v1/device-info":
        return { status: 200, json: await deviceInfo(body) };
      case "GET /agent/v1/notifications":
        return { status: 200, json: await notifications() };
      case "POST /agent/v1/tap":
        return { status: 200, json: await tap(body) };
      case "POST /agent/v1/swipe":
        return { status: 200, json: await swipe(body) };
      case "POST /agent/v1/input":
        return { status: 200, json: await input(body) };
      case "POST /agent/v1/key":
        return { status: 200, json: await key(body) };
      case "POST /agent/v1/open-app":
        return { status: 200, json: await openApp(body) };
      case "POST /agent/v1/file-push":
        return { status: 200, json: await filePush(body) };
      case "POST /agent/v1/file-pull":
        return { status: 200, json: await filePull(body) };
      case "POST /agent/v1/screenshot": {
        const { serial, png } = await screenshot(body);
        if (body.format === "png") {
          return { status: 200, binary: png, contentType: "image/png", serial };
        }
        return {
          status: 200,
          json: {
            ok: true, action: "screenshot", serial,
            format: "png", encoding: "base64",
            size: png.length, data: png.toString("base64"),
          },
        };
      }
      default: {
        const known = [
          "/agent/v1/health", "/agent/v1/status", "/agent/v1/device-info",
          "/agent/v1/notifications", "/agent/v1/tap", "/agent/v1/swipe",
          "/agent/v1/input", "/agent/v1/key", "/agent/v1/screenshot",
          "/agent/v1/open-app", "/agent/v1/file-push", "/agent/v1/file-pull",
        ];
        if (known.includes(pathname)) {
          throw new AgentError(405, "method_not_allowed", `方法不允许：${route}`);
        }
        throw new AgentError(404, "not_found", `接口不存在：${pathname}`);
      }
    }
  }

  return { handle, adbPath, deviceInfo, notifications, screenshot };
}

/**
 * 独立服务（server.mjs/CLI/MCP）的通知来源：读伴侣缓存文件
 * ~/.twinlink/notifications.json（Mac App 收到通知时写入、网页后端有内存历史）。
 * 没有缓存时返回空 + 说明，不编造。
 */
export function readNotificationsCache(env = process.env) {
  const file = defaultNotificationsFile(env);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    const list = Array.isArray(parsed) ? parsed : parsed.notifications;
    if (Array.isArray(list)) return { notifications: list.slice(-50) };
  } catch {
    // 无缓存
  }
  return {
    notifications: [],
    note: "暂无通知缓存：手机与 TwinLink 伴侣配对并开启通知同步后，通知会缓存到本机再出现在这里；网页版后端运行时也可直接提供。",
  };
}

/** 错误响应体统一形态：{error:{code,message,...}} */
export function errorBody(err) {
  if (err instanceof AgentError) {
    return { error: { code: err.code, message: err.message, ...err.extra } };
  }
  return { error: { code: "internal_error", message: err?.message ?? String(err) } };
}

export function errorStatus(err) {
  return err instanceof AgentError ? err.status : 500;
}
