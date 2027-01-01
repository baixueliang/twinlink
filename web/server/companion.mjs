/**
 * 伴侣通道（桌面端）：与手机 TwinLink 的 /v1 协议。
 *
 * 桌面监听 49321（局域网），手机监听 49322：
 *   POST 手机 /v1/connect-request {desktopName,desktopHost,desktopPort}
 *        -> 200 {token,phoneName,phonePort} / 403 拒绝 / 408 超时
 *   GET/POST /v1/settings（需 token）{clipboardDesktopToPhone,
 *        clipboardPhoneToDesktop, notificationSync,
 *        notificationMode:"all"|"code"|"important", importantApps:[]}
 *        默认全开 mode=all；任一端改动推送对方、各自持久化。
 *   POST /v1/clipboard {text}（需 token）：对方剪贴板文本（方向开关在接收端把关）
 *   POST /v1/notifications {app,title,text,code?}（需 token）：手机通知推桌面
 *   POST /v1/pair {code,phoneName,phoneHost,phonePort}：手机扫电脑二维码配对，
 *        码 6 位/5 分钟/一次性/失败 5 次作废/仅局域网/上限 4 台，
 *        成功 200 {token,desktopName}，失败 401/403。
 * token 校验：Authorization: Bearer <token> 或 x-twinlink-token 头，二者任一匹配。
 * 未配对（无 token 在册）时 /v1/* 一律 401。
 *
 * 本模块只管状态与协议，前端经 /api/companion/* 读写（见 api.mjs），
 * 手机直连 /v1/*（独立监听，见 index.mjs 的 companion 监听）。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

export const PHONE_PORT = 49322;
export const DESKTOP_PORT = 49321;

export const DEFAULT_SYNC_SETTINGS = {
  clipboardDesktopToPhone: true,
  clipboardPhoneToDesktop: true,
  notificationSync: true,
  notificationMode: "all",
  importantApps: [],
  verificationCodeAlways: true,
};

export function normalizeSyncSettings(raw) {
  if (!raw || typeof raw !== "object") return structuredClone(DEFAULT_SYNC_SETTINGS);
  const modes = ["all", "code", "important"];
  return {
    clipboardDesktopToPhone: raw.clipboardDesktopToPhone !== false,
    clipboardPhoneToDesktop: raw.clipboardPhoneToDesktop !== false,
    notificationSync: raw.notificationSync !== false,
    notificationMode: modes.includes(raw.notificationMode) ? raw.notificationMode : "all",
    importantApps: Array.isArray(raw.importantApps)
      ? [...new Set(raw.importantApps.map((a) => String(a).trim()).filter(Boolean))].slice(0, 50)
      : [],
    verificationCodeAlways: raw.verificationCodeAlways !== false,
  };
}

export const PAIRING_CODE_TTL_MS = 5 * 60 * 1000;
export const PAIRING_MAX_ATTEMPTS = 5;
export const PAIRING_MAX_DEVICES = 4;
/** 配对 token 定死 32 字节随机数 -> 64 位小写 hex，与安卓 isValidTokenFormat 一致。 */
export const PAIRING_TOKEN_BYTES = 32;

export const isValidPairingToken = (token) =>
  typeof token === "string" && /^[0-9a-f]{64}$/.test(token);

/** 手机稳定身份（安卓首次启动生成并持久化的 UUID）；非法/缺失返回空串走 host 兜底。 */
export function normalizeDeviceId(raw) {
  if (typeof raw !== "string") return "";
  const s = raw.trim().toLowerCase();
  return /^[0-9a-f-]{8,64}$/.test(s) ? s : "";
}

const normalizeHost = (raw) =>
  typeof raw === "string" ? raw.trim().toLowerCase().replace(/\.local$/, "").replace(/\.$/, "") : "";

/**
 * 两条配对记录是否同一台手机：deviceId 都在时只认 deviceId（IP 被别的手机
 * 复用不误并）；任一缺 deviceId（旧版 App/旧记录）时退回 host 相同判定，
 * 同机重配替换旧 token、不占新名额。
 */
export function sameDeviceIdentity(a, b) {
  const idA = normalizeDeviceId(a?.deviceId);
  const idB = normalizeDeviceId(b?.deviceId);
  if (idA && idB) return idA === idB;
  const hostA = normalizeHost(a?.phoneHost ?? a?.host);
  const hostB = normalizeHost(b?.phoneHost ?? b?.host);
  return Boolean(hostA && hostB && hostA === hostB);
}

/** 已配对记录落盘位置：~/.twinlink/companion-pairings.json（与 agent-token 同目录）。 */
export function defaultCompanionStorePath(env = process.env, home = os.homedir()) {
  const override = env.TWINLINK_COMPANION_STORE;
  if (typeof override === "string" && override.trim()) return override.trim();
  return path.join(home, ".twinlink", "companion-pairings.json");
}

function sanitizeDeviceEntry(raw, nowMs) {
  if (!raw || typeof raw !== "object") return null;
  const token = typeof raw.token === "string" ? raw.token.trim() : "";
  if (!token) return null;
  const portRaw = raw.phonePort ?? raw.port;
  return {
    token,
    deviceId: normalizeDeviceId(raw.deviceId),
    phoneName:
      typeof (raw.phoneName ?? raw.name) === "string" && (raw.phoneName ?? raw.name).trim()
        ? (raw.phoneName ?? raw.name).trim().slice(0, 64)
        : "Android 手机",
    phoneHost: normalizeHost(raw.phoneHost ?? raw.host),
    phonePort:
      typeof portRaw === "number" && portRaw >= 1 && portRaw <= 65535
        ? Math.floor(portRaw)
        : PHONE_PORT,
    updatedAt: typeof raw.updatedAt === "number" && raw.updatedAt > 0 ? raw.updatedAt : nowMs,
  };
}

/** 记录列表清理：同 token/同身份只留最新一条，上限 4 台留最近更新的。 */
export function pruneDeviceEntries(entries, nowMs = Date.now()) {
  const clean = (entries ?? []).map((e) => sanitizeDeviceEntry(e, nowMs)).filter(Boolean);
  clean.sort((x, y) => y.updatedAt - x.updatedAt);
  const kept = [];
  for (const entry of clean) {
    if (kept.some((k) => k.token === entry.token || sameDeviceIdentity(k, entry))) continue;
    kept.push(entry);
    if (kept.length >= PAIRING_MAX_DEVICES) break;
  }
  return kept.reverse();
}

/** 仅局域网地址（私有/回环/链路本地），与前端 lib/pairing 同规则。 */
export function isLanAddress(ip) {
  const s = String(ip ?? "").trim().toLowerCase().replace(/^::ffff:/, "");
  if (s.includes(":")) return s === "::1" || s.startsWith("fe80:") || s.startsWith("fc") || s.startsWith("fd");
  const parts = s.split(".");
  if (parts.length !== 4 || parts.some((x) => !/^\d+$/.test(x) || Number(x) > 255)) return false;
  const [a, b] = parts.map(Number);
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

/**
 * 本机局域网接口候选（按可信度排序）。
 * 真机教训：Windows 开着代理 TUN 时接口一堆——ninja-tun 198.18.x、
 * Tailscale 100.124.x、Hyper-V vEthernet 172.21.x、WLAN 192.168.1.122。
 * 随便拿第一个非内网 IPv4 会拿到 TUN/Tailscale 地址，手机回连不到；
 * mDNS 组播不绑接口也会被 TUN 吞掉，扫描永远扫不到手机。
 * 规则：只认私有网段（192.168 > 10 > 172.16/12），
 * 接口名带 tun/tailscale/virtual/vethernet/vmware 等虚拟字样再降一级。
 */
export function lanCandidates(interfaces = os.networkInterfaces()) {
  const rank = (ip) => {
    const [a, b] = ip.split(".").map(Number);
    if (a === 192 && b === 168) return 0;
    if (a === 10) return 1;
    if (a === 172 && b >= 16 && b <= 31) return 2;
    return null;
  };
  const virtualName = /tun|tap|tailscale|virtual|vethernet|vmware|vbox|hyper-v|loopback|蓝牙|bluetooth/i;
  const found = [];
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.family !== "IPv4" || entry.internal) continue;
      const r = rank(entry.address);
      if (r === null) continue;
      if (found.some((x) => x.address === entry.address)) continue;
      found.push({ address: entry.address, score: r * 2 + (virtualName.test(name) ? 1 : 0) });
    }
  }
  return found.sort((x, y) => x.score - y.score).map((x) => x.address);
}

/** 本机局域网 IPv4（connect-request 里告诉手机回连地址）；没有返回空串。 */
export function lanAddress(interfaces = os.networkInterfaces()) {
  return lanCandidates(interfaces)[0] ?? "";
}

/**
 * 伴侣状态：当前同步设置、已配对设备记录、待前端消费的事件队列
 * （手机推来的通知/剪贴板/设置变更）。队列有界，防手机狂推撑爆内存。
 *
 * 已配对记录（token+deviceId/host 身份）落盘到 storePath（生产入口传
 * ~/.twinlink/companion-pairings.json），服务重启启动即恢复，手机回连
 * /v1/* 不必等前端打开再登记；同机重配替换旧 token（旧 token 立即失效），
 * 前端权威同步（解除配对）删掉的记录同步清掉。storePath 为空时只存内存（单测）。
 * 配对码过期后服务端自动换新码（定时器 + 状态回读时懒刷新）；失败 5 次
 * 作废不自动刷新（防绕过限次爆破），须前端手动刷新，前端状态以回读为准。
 */
export function createCompanionState({ storePath = null, now = Date.now, logger = console } = {}) {
  let settings = structuredClone(DEFAULT_SYNC_SETTINGS);
  let devices = loadDevices();
  const notifications = [];
  // Agent 协议 /agent/v1/notifications 读的历史（drain 不清，保留最近 50 条）。
  const notificationHistory = [];
  const clipboardTexts = [];
  const pairings = [];
  let settingsFromPhone = null;
  let pairingCode = null; // {code, expiresAt, attempts, used}
  let pairingTimer = null;
  let desktopName = "TwinLink 电脑";

  function loadDevices() {
    if (!storePath) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(storePath, "utf8"));
      const list = Array.isArray(parsed) ? parsed : parsed?.devices;
      return pruneDeviceEntries(Array.isArray(list) ? list : [], now());
    } catch (err) {
      if (err?.code !== "ENOENT") {
        // 坏文件不冒充空记录静默吞掉：改名留证后按无记录启动，前端登记可重建。
        try { fs.renameSync(storePath, `${storePath}.corrupt-${now()}`); } catch { /* 留证失败不拦启动 */ }
        logger.log?.(`已配对记录文件读不了（${err.message}），已改名留证，按无记录启动`);
      }
      return [];
    }
  }

  function persistDevices() {
    if (!storePath) return;
    try {
      fs.mkdirSync(path.dirname(storePath), { recursive: true });
      const tmp = `${storePath}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify({ v: 1, devices }, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, storePath);
    } catch (err) {
      logger.log?.(`已配对记录落盘失败（${err.message}），重启后需前端重新登记`);
    }
  }

  /** 登记/替换一条记录：同身份旧记录（旧 token）先清掉，再入册并落盘。 */
  function upsertDevice(entry) {
    devices = devices.filter(
      (d) => d.token !== entry.token && !sameDeviceIdentity(d, entry),
    );
    devices.push(entry);
    devices = pruneDeviceEntries(devices, now());
    persistDevices();
  }

  function pairingStatus() {
    if (!pairingCode) return { active: false, reason: "none", attemptsLeft: PAIRING_MAX_ATTEMPTS };
    const remainingMs = Math.max(0, pairingCode.expiresAt - now());
    const voided = pairingCode.attempts >= PAIRING_MAX_ATTEMPTS;
    return {
      active: !pairingCode.used && !voided && remainingMs > 0,
      reason: pairingCode.used ? "used" : voided ? "voided" : remainingMs <= 0 ? "expired" : "active",
      code: pairingCode.code,
      expiresAt: pairingCode.expiresAt,
      remainingMs,
      attemptsLeft: Math.max(0, PAIRING_MAX_ATTEMPTS - pairingCode.attempts),
      name: desktopName,
      host: lanAddress(),
      port: DESKTOP_PORT,
    };
  }

  function schedulePairingRefresh() {
    if (pairingTimer) clearTimeout(pairingTimer);
    pairingTimer = null;
    if (!pairingCode || pairingCode.used) return;
    const delay = Math.max(0, pairingCode.expiresAt - now()) + 50;
    pairingTimer = setTimeout(() => {
      pairingTimer = null;
      // 过期自动换新码；已用/失败作废的不自动换（作废须手动刷新防爆破绕限）。
      if (pairingCode && !pairingCode.used && pairingCode.attempts < PAIRING_MAX_ATTEMPTS
          && now() > pairingCode.expiresAt) {
        issueCode();
      }
    }, delay);
    pairingTimer.unref?.();
  }

  function issueCode() {
    pairingCode = {
      code: String(crypto.randomInt(0, 1_000_000)).padStart(6, "0"),
      expiresAt: now() + PAIRING_CODE_TTL_MS,
      attempts: 0,
      used: false,
    };
    schedulePairingRefresh();
    return pairingStatus();
  }

  return {
    getSettings: () => structuredClone(settings),
    /** 前端改设置：更新桌面副本（推送手机由前端经 /api/companion/push-settings 做）。 */
    setSettingsFromDesktop(next) {
      settings = normalizeSyncSettings(next);
      return structuredClone(settings);
    },
    /** 手机 POST /v1/settings：更新副本并排队通知前端应用。 */
    setSettingsFromPhone(next) {
      settings = normalizeSyncSettings(next);
      settingsFromPhone = structuredClone(settings);
      return structuredClone(settings);
    },
    /** 已配对记录回读（前端启动合并恢复用；含 token，只走本地 API）。 */
    listDevices: () => devices.map((d) => ({ ...d })),
    /**
     * 前端登记已配对设备。默认合并：同身份替换旧 token、不删服务端已有记录
     * （前端本地记录丢了时启动登记空列表不能把恢复的记录清掉）；
     * authoritative=true 时以该列表为准（解除配对后同步撤销）。
     * 入参可为设备对象数组，或旧版 token 字符串数组（身份未知、只认 token，
     * 已有记录的身份信息保留）。
     */
    setTokens(list, { authoritative = false } = {}) {
      const incoming = (list ?? [])
        .map((item) =>
          typeof item === "string"
            ? sanitizeDeviceEntry(
                { ...(devices.find((d) => d.token === item) ?? {}), token: item },
                now(),
              )
            : sanitizeDeviceEntry(item, now()),
        )
        .filter(Boolean);
      if (authoritative) {
        devices = pruneDeviceEntries(incoming, now());
        persistDevices();
        return;
      }
      for (const entry of incoming) {
        // 满员时新身份不静默踢掉旧设备（前端上限判定先行，这里只兜底不登记）。
        const known = devices.some(
          (d) => d.token === entry.token || sameDeviceIdentity(d, entry),
        );
        if (!known && devices.length >= PAIRING_MAX_DEVICES) continue;
        upsertDevice(entry);
      }
    },
    tokenAccepted(provided) {
      return typeof provided === "string" && provided !== ""
        && devices.some((d) => d.token === provided);
    },
    pushNotification(n) {
      notifications.push(n);
      if (notifications.length > 50) notifications.splice(0, notifications.length - 50);
      notificationHistory.push(n);
      if (notificationHistory.length > 50) {
        notificationHistory.splice(0, notificationHistory.length - 50);
      }
    },
    /** Agent 协议读通知历史（不 drain，前端轮询不受影响）。 */
    peekNotifications() {
      return [...notificationHistory];
    },
    pushClipboard(text) {
      clipboardTexts.push(text);
      if (clipboardTexts.length > 20) clipboardTexts.splice(0, clipboardTexts.length - 20);
    },
    /** 生成/刷新配对码（6 位，5 分钟，一次性）；旧码立即作废。 */
    issuePairingCode(name) {
      if (typeof name === "string" && name.trim()) desktopName = name.trim();
      const status = issueCode();
      return {
        code: status.code,
        expiresAt: status.expiresAt,
        name: status.name,
        host: status.host,
        port: status.port,
      };
    },
    /**
     * 配对码状态回读（前端轮询以此为准，不靠本地倒计时猜）：
     * 无码/已用/已过期时服务端自动换新码并回 refreshed=true；
     * 失败作废如实回 voided、不自动换码，须用户手动刷新。
     */
    getPairingCodeStatus(name) {
      if (typeof name === "string" && name.trim()) desktopName = name.trim();
      const status = pairingStatus();
      if (status.reason === "voided") return { ...status, refreshed: false };
      if (!status.active) return { ...issueCode(), refreshed: true };
      return { ...status, refreshed: false };
    },
    /**
     * 手机扫码配对校验：仅局域网 403；码过期/已用/失败超限/不对 401；
     * 码对但新设备且已满 4 台 403（同机重配认 deviceId/host，不占名额、
     * 替换旧 token）。成功发 32 字节 token 并登记落盘、入队 pairing 事件。
     */
    attemptPair({ code, phoneName, phoneHost, phonePort, deviceId }, remoteIp) {
      if (!isLanAddress(remoteIp)) return { status: 403, body: { error: "仅局域网内可配对" } };
      if (!pairingCode || pairingCode.used || now() > pairingCode.expiresAt) {
        return { status: 401, body: { error: "配对码已过期或已使用，请刷新二维码" } };
      }
      if (pairingCode.attempts >= PAIRING_MAX_ATTEMPTS) {
        return { status: 401, body: { error: "配对码失败次数过多，已作废，请刷新二维码" } };
      }
      if (typeof code !== "string" || code !== pairingCode.code) {
        pairingCode.attempts += 1;
        return {
          status: 401,
          body: {
            error:
              pairingCode.attempts >= PAIRING_MAX_ATTEMPTS
                ? "配对码失败次数过多，已作废，请刷新二维码"
                : "配对码不对",
          },
        };
      }
      const entry = sanitizeDeviceEntry(
        {
          token: "pending",
          deviceId,
          phoneName,
          phoneHost: typeof phoneHost === "string" && phoneHost ? phoneHost : String(remoteIp ?? ""),
          phonePort,
          updatedAt: now(),
        },
        now(),
      );
      const known = devices.some((d) => sameDeviceIdentity(d, entry));
      if (!known && devices.length >= PAIRING_MAX_DEVICES) {
        return { status: 403, body: { error: "配对已满 4 台" } };
      }
      pairingCode.used = true;
      if (pairingTimer) clearTimeout(pairingTimer);
      pairingTimer = null;
      entry.token = crypto.randomBytes(PAIRING_TOKEN_BYTES).toString("hex");
      upsertDevice(entry);
      pairings.push({
        token: entry.token,
        deviceId: entry.deviceId,
        phoneName: entry.phoneName,
        phoneHost: entry.phoneHost,
        phonePort: entry.phonePort,
      });
      return { status: 200, body: { token: entry.token, desktopName } };
    },
    /** 前端轮询取走事件（drain 语义，取走即清）。 */
    drainEvents() {
      const events = {
        notifications: notifications.splice(0),
        clipboard: clipboardTexts.splice(0),
        settings: settingsFromPhone,
        pairings: pairings.splice(0),
      };
      settingsFromPhone = null;
      return events;
    },
  };
}

function requestToken(req) {
  const auth = req.headers?.authorization;
  if (typeof auth === "string" && auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  const header = req.headers?.["x-twinlink-token"];
  return typeof header === "string" ? header : null;
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  res.end(body);
}

async function readJson(req, limit = 256 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limit) throw Object.assign(new Error("请求体太大了"), { statusCode: 413 });
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("bad");
    return parsed;
  } catch {
    throw Object.assign(new Error("请求体不是合法的 JSON 对象"), { statusCode: 400 });
  }
}

/**
 * /v1/* 路由处理（手机直连）。返回 true 表示已处理。
 * 设置/剪贴板/通知都需 token；方向开关不在这里拦——
 * 剪贴板是否应用、通知是否弹由前端按设置决定（关时不应用/不弹），
 * 这里只入队，队列有界。
 */
export async function handleCompanionRequest(state, req, res, url) {
  const route = `${req.method} ${url.pathname}`;
  if (route === "POST /v1/pair") {
    try {
      const body = await readJson(req);
      const result = state.attemptPair(body, req.socket?.remoteAddress ?? "");
      sendJson(res, result.status, result.body);
    } catch (err) {
      sendJson(res, err.statusCode ?? 500, { error: err.message || "服务器内部错误" });
    }
    return true;
  }
  const known = new Set([
    "GET /v1/settings",
    "POST /v1/settings",
    "POST /v1/clipboard",
    "POST /v1/notifications",
  ]);
  if (!known.has(route)) {
    if (url.pathname.startsWith("/v1/")) {
      sendJson(res, 404, { error: `接口不存在：${url.pathname}` });
      return true;
    }
    return false;
  }
  if (!state.tokenAccepted(requestToken(req))) {
    sendJson(res, 401, { error: "token 不对或未配对" });
    return true;
  }
  try {
    if (route === "GET /v1/settings") {
      sendJson(res, 200, state.getSettings());
    } else if (route === "POST /v1/settings") {
      const body = await readJson(req);
      sendJson(res, 200, state.setSettingsFromPhone(body));
    } else if (route === "POST /v1/clipboard") {
      const body = await readJson(req);
      if (typeof body.text === "string" && body.text) state.pushClipboard(body.text);
      sendJson(res, 200, { ok: true });
    } else if (route === "POST /v1/notifications") {
      const body = await readJson(req);
      const n = {
        app: typeof body.app === "string" ? body.app : "",
        title: typeof body.title === "string" ? body.title : "",
        text: typeof body.text === "string" ? body.text : "",
        ...(typeof body.code === "string" && body.code ? { code: body.code } : {}),
        at: Date.now(),
      };
      if (n.app || n.title || n.text) state.pushNotification(n);
      sendJson(res, 200, { ok: true });
    }
  } catch (err) {
    sendJson(res, err.statusCode ?? 500, { error: err.message || "服务器内部错误" });
  }
  return true;
}

/** 独立的伴侣监听（局域网 49321），只服务 /v1/*，其余 404。 */
export function createCompanionServer(state, { logger = console } = {}) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://twinlink.local");
    void handleCompanionRequest(state, req, res, url).then((handled) => {
      if (!handled && !res.headersSent) sendJson(res, 404, { error: "接口不存在" });
    });
  });
  return {
    server,
    listen(port = DESKTOP_PORT, host = "0.0.0.0") {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.removeListener("error", reject);
          logger.log?.(`伴侣通道已监听 ${host}:${port}（手机回连 /v1/settings 等）`);
          resolve(server.address());
        });
      });
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

/* ---------------- 桌面 -> 手机客户端 ---------------- */

function phoneBase(host, port) {
  return `http://${host}:${port || PHONE_PORT}`;
}

function tokenHeaders(token) {
  return {
    "content-type": "application/json",
    authorization: `Bearer ${token}`,
    "x-twinlink-token": token,
  };
}

/**
 * 发起 connect-request，等手机用户确认。超时（默认 65s）按协议记 408。
 * 返回 {status, body}，语义解析在前端纯逻辑 parseConnectResponse。
 */
export async function connectRequest(
  { host, port = PHONE_PORT, desktopName, desktopHost, desktopPort = DESKTOP_PORT },
  { fetchImpl = fetch, timeoutMs = 65_000 } = {},
) {
  try {
    const res = await fetchImpl(`${phoneBase(host, port)}/v1/connect-request`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ desktopName, desktopHost, desktopPort }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await res.json().catch(() => ({}));
    return { status: res.status, body };
  } catch (err) {
    const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
    return {
      status: timedOut ? 408 : 0,
      body: { error: timedOut ? "等手机确认超时" : `连不上手机伴侣通道：${err.message}` },
    };
  }
}

export async function pushSettingsToPhone(
  { host, port = PHONE_PORT, token, settings },
  { fetchImpl = fetch, timeoutMs = 8_000 } = {},
) {
  const res = await fetchImpl(`${phoneBase(host, port)}/v1/settings`, {
    method: "POST",
    headers: tokenHeaders(token),
    body: JSON.stringify(normalizeSyncSettings(settings)),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`推送设置到手机失败（HTTP ${res.status}）`);
  return normalizeSyncSettings(await res.json().catch(() => settings));
}

export async function fetchSettingsFromPhone(
  { host, port = PHONE_PORT, token },
  { fetchImpl = fetch, timeoutMs = 8_000 } = {},
) {
  const res = await fetchImpl(`${phoneBase(host, port)}/v1/settings`, {
    headers: tokenHeaders(token),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`读取手机设置失败（HTTP ${res.status}）`);
  return normalizeSyncSettings(await res.json());
}

export async function pushClipboardToPhone(
  { host, port = PHONE_PORT, token, text },
  { fetchImpl = fetch, timeoutMs = 8_000 } = {},
) {
  const res = await fetchImpl(`${phoneBase(host, port)}/v1/clipboard`, {
    method: "POST",
    headers: tokenHeaders(token),
    body: JSON.stringify({ text }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`发送剪贴板到手机失败（HTTP ${res.status}）`);
}

/** 找手机响铃：POST 手机 /v1/ring（需 token），手机闹钟通道真播放。 */
export async function ringPhone(
  { host, port = PHONE_PORT, token, action = "start", seconds = 30 },
  { fetchImpl = fetch, timeoutMs = 8_000 } = {},
) {
  const res = await fetchImpl(`${phoneBase(host, port)}/v1/ring`, {
    method: "POST",
    headers: tokenHeaders(token),
    body: JSON.stringify({ action, seconds }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`让手机响铃失败（HTTP ${res.status}）`);
  return res.json().catch(() => ({ ok: true }));
}
