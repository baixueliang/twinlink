/**
 * 用户可配置代理（设置页，默认关）。
 *
 * - 只影响 TwinLink 自己的联网（桌面→手机伴侣请求），不改系统代理；
 *   改系统代理是 applyToSystem 单独动作，前端弹确认后才调用。
 * - 配置存本地文件（缓存目录下 twinlink-proxy.json，目录 0700 / 文件 0600），
 *   密码只存后端、永不回前端（GET 只回 hasPassword）。
 * - 局域网默认直连：绕过列表命中（CIDR/通配/<local>）的目标不走代理，
 *   手机在局域网时伴侣请求直连，与前端 lib/proxy 同规则。
 * - 测试是真握手：HTTP 走 CONNECT、SOCKS5 走 greeting+auth+connect，
 *   连通目标 example.com:80 才算 ok，不假装成功。
 */
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";

import { runRaw } from "./runner.mjs";
import { INTERNET_SETTINGS_KEY } from "./proxy.mjs";

export const DEFAULT_PROXY_BYPASS = [
  "localhost",
  "127.0.0.0/8",
  "192.168.0.0/16",
  "10.0.0.0/8",
  "172.16.0.0/12",
  "*.local",
  "<local>",
];

export const DEFAULT_USER_PROXY = {
  enabled: false,
  type: "http",
  host: "",
  port: 7897,
  username: "",
  password: "",
  bypass: [...DEFAULT_PROXY_BYPASS],
};

export function normalizeUserProxy(raw) {
  if (!raw || typeof raw !== "object") return structuredClone(DEFAULT_USER_PROXY);
  const bypass = Array.isArray(raw.bypass)
    ? [...new Set(raw.bypass.map((s) => String(s).trim()).filter(Boolean))].slice(0, 100)
    : [...DEFAULT_PROXY_BYPASS];
  return {
    enabled: raw.enabled === true,
    type: raw.type === "socks5" ? "socks5" : "http",
    host: typeof raw.host === "string" ? raw.host.trim() : "",
    port:
      typeof raw.port === "number" && raw.port >= 1 && raw.port <= 65535
        ? Math.floor(raw.port)
        : DEFAULT_USER_PROXY.port,
    username: typeof raw.username === "string" ? raw.username : "",
    password: typeof raw.password === "string" ? raw.password : "",
    bypass: bypass.length ? bypass : [...DEFAULT_PROXY_BYPASS],
  };
}

/** 回前端的形状：去掉密码明文，只留 hasPassword。 */
export function publicUserProxy(cfg) {
  const { password, ...rest } = normalizeUserProxy(cfg);
  return { ...rest, hasPassword: Boolean(password) };
}

export function validateUserProxy(cfg) {
  if (!cfg.enabled) return null;
  if (!cfg.host) return "先填代理地址（例如 127.0.0.1）";
  if (!/^[A-Za-z0-9._-]+$/.test(cfg.host)) return "代理地址格式不对（只填主机名或 IP）";
  if (!Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535)
    return "代理端口应在 1–65535 之间";
  return null;
}

/* ---------------- 绕过判断（与前端 lib/proxy 同规则） ---------------- */

const ipv4ToInt = (ip) => {
  const parts = String(ip).split(".");
  if (parts.length !== 4 || parts.some((p) => !/^\d+$/.test(p) || Number(p) > 255)) return null;
  return parts.reduce((acc, p) => acc * 256 + Number(p), 0);
};

function bypassEntryMatches(entry, host) {
  const e = String(entry).trim().toLowerCase();
  const h = String(host).trim().toLowerCase();
  if (!e || !h) return false;
  if (e === "<local>") return !h.includes(".");
  if (e.includes("/")) {
    const [base, bitsRaw] = e.split("/");
    const bits = Number(bitsRaw);
    const baseInt = ipv4ToInt(base ?? "");
    const hostInt = ipv4ToInt(h);
    if (baseInt === null || hostInt === null || !(bits >= 0 && bits <= 32)) return false;
    if (bits === 0) return true;
    const mask = (0xffffffff << (32 - bits)) >>> 0;
    return (baseInt & mask) === (hostInt & mask);
  }
  if (e.includes("*")) {
    const pattern = new RegExp(
      `^${e.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`,
    );
    return pattern.test(h);
  }
  return e === h || h.endsWith(`.${e}`);
}

export function shouldBypass(host, bypass) {
  return (bypass ?? []).some((entry) => bypassEntryMatches(entry, host));
}

/* ---------------- 代理握手（测试 + 伴侣请求隧道共用） ---------------- */

function connectTcp(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`连代理 ${host}:${port} 超时`));
    }, timeoutMs);
    socket.once("connect", () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once("error", (err) => {
      clearTimeout(timer);
      reject(new Error(`连不上代理 ${host}:${port}：${err.message}`));
    });
  });
}

function readOnce(socket, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("等代理响应超时")), timeoutMs);
    socket.once("data", (chunk) => {
      clearTimeout(timer);
      resolve(chunk);
    });
    socket.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function httpConnectTunnel(cfg, targetHost, targetPort, timeoutMs) {
  const socket = await connectTcp(cfg.host, cfg.port, timeoutMs);
  try {
    const auth = cfg.username
      ? `Proxy-Authorization: Basic ${Buffer.from(`${cfg.username}:${cfg.password}`).toString("base64")}\r\n`
      : "";
    socket.write(
      `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n${auth}Proxy-Connection: close\r\n\r\n`,
    );
    const head = (await readOnce(socket, timeoutMs)).toString("latin1");
    const status = Number(/^HTTP\/\d\.\d (\d{3})/.exec(head)?.[1] ?? 0);
    if (status !== 200) {
      throw new Error(
        status === 407
          ? "代理要求账号密码（407），检查用户名密码"
          : `代理拒绝 CONNECT（HTTP ${status || "无响应"}）`,
      );
    }
    return socket;
  } catch (err) {
    socket.destroy();
    throw err;
  }
}

async function socks5Tunnel(cfg, targetHost, targetPort, timeoutMs) {
  const socket = await connectTcp(cfg.host, cfg.port, timeoutMs);
  try {
    const methods = cfg.username ? [0x00, 0x02] : [0x00];
    socket.write(Buffer.from([0x05, methods.length, ...methods]));
    const greeting = await readOnce(socket, timeoutMs);
    if (greeting[0] !== 0x05 || greeting[1] === 0xff) throw new Error("SOCKS5 代理不接受连接方式");
    if (greeting[1] === 0x02) {
      const user = Buffer.from(cfg.username);
      const pass = Buffer.from(cfg.password);
      socket.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]));
      const authRes = await readOnce(socket, timeoutMs);
      if (authRes[1] !== 0x00) throw new Error("SOCKS5 账号密码不对");
    }
    const hostBytes = Buffer.from(targetHost);
    const portBytes = Buffer.from([(targetPort >> 8) & 0xff, targetPort & 0xff]);
    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hostBytes.length]), hostBytes, portBytes]));
    const reply = await readOnce(socket, timeoutMs);
    if (reply[0] !== 0x05 || reply[1] !== 0x00)
      throw new Error(`SOCKS5 连接目标失败（代码 ${reply[1] ?? "?"}）`);
    return socket;
  } catch (err) {
    socket.destroy();
    throw err;
  }
}

export function openProxyTunnel(cfg, targetHost, targetPort, timeoutMs = 8_000) {
  return cfg.type === "socks5"
    ? socks5Tunnel(cfg, targetHost, targetPort, timeoutMs)
    : httpConnectTunnel(cfg, targetHost, targetPort, timeoutMs);
}

/* ---------------- 服务层 ---------------- */

/**
 * options: configPath（配置文件路径）、platform、exec（改系统代理用）、
 * testTarget（测试目标，默认 example.com:80）。
 */
export function createUserProxyService({
  configPath,
  platform = process.platform,
  exec = (program, args) => runRaw(program, args, { timeoutMs: 10_000 }),
  testTarget = { host: "example.com", port: 80 },
} = {}) {
  let cache = null;

  function load() {
    if (cache) return cache;
    try {
      cache = normalizeUserProxy(JSON.parse(fs.readFileSync(configPath, "utf8")));
    } catch {
      cache = structuredClone(DEFAULT_USER_PROXY);
    }
    return cache;
  }

  function save(next) {
    const current = load();
    const merged = normalizeUserProxy({
      ...next,
      // password undefined=不改，""=清除，字符串=设置
      password: next?.password === undefined ? current.password : next.password,
    });
    const err = validateUserProxy(merged);
    if (err) throw Object.assign(new Error(err), { statusCode: 400 });
    fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(configPath, JSON.stringify(merged, null, 2), { mode: 0o600 });
    try {
      fs.chmodSync(configPath, 0o600);
    } catch {
      /* Windows 无 POSIX 权限位，靠用户目录 ACL */
    }
    cache = merged;
    return publicUserProxy(merged);
  }

  /** 真握手测试：用传入配置（密码未填则用已存的）连通测试目标才算 ok。 */
  async function test(next) {
    const current = load();
    const cfg = normalizeUserProxy({
      ...next,
      enabled: true,
      password: next?.password === undefined ? current.password : next.password,
    });
    const err = validateUserProxy(cfg);
    if (err) return { ok: false, error: err };
    const started = Date.now();
    try {
      const socket = await openProxyTunnel(cfg, testTarget.host, testTarget.port, 8_000);
      socket.destroy();
      return { ok: true, ms: Date.now() - started };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  /**
   * 给伴侣请求用的 fetch：代理关/命中绕过 → 原生 fetch 直连；
   * 否则经代理隧道发 http 请求（响应包装成 fetch 风格的最小接口，
   * companion.mjs 只用 ok/status/json）。
   */
  function fetchFor(targetHost) {
    const cfg = load();
    if (!cfg.enabled || shouldBypass(targetHost, cfg.bypass)) return fetch;
    return async (url, init = {}) => {
      const u = new URL(url);
      const targetPort = Number(u.port || 80);
      const socket = await openProxyTunnel(cfg, u.hostname, targetPort, 10_000);
      return new Promise((resolve, reject) => {
        const req = http.request(
          {
            host: u.hostname,
            port: targetPort,
            path: `${u.pathname}${u.search}`,
            method: init.method ?? "GET",
            headers: { ...(init.headers ?? {}), host: u.host, connection: "close" },
            createConnection: () => socket,
          },
          (res) => {
            const chunks = [];
            res.on("data", (c) => chunks.push(c));
            res.on("end", () => {
              const text = Buffer.concat(chunks).toString("utf8");
              resolve({
                ok: res.statusCode >= 200 && res.statusCode < 300,
                status: res.statusCode,
                json: async () => JSON.parse(text),
                text: async () => text,
              });
            });
          },
        );
        req.on("error", reject);
        if (init.signal) {
          init.signal.addEventListener?.("abort", () => req.destroy(new Error("请求超时")), {
            once: true,
          });
        }
        if (init.body) req.write(init.body);
        req.end();
      });
    };
  }

  /** 把已保存配置写进系统代理（单独动作，前端确认后调用）。 */
  async function applyToSystem() {
    const cfg = load();
    const err = validateUserProxy(cfg);
    if (err) return { ok: false, error: err };
    try {
      if (platform === "win32") {
        const server =
          cfg.type === "socks5" ? `socks=${cfg.host}:${cfg.port}` : `${cfg.host}:${cfg.port}`;
        const override = cfg.bypass
          .map((e) => (e === "192.168.0.0/16" ? "192.168.*" : e === "10.0.0.0/8" ? "10.*" : e === "127.0.0.0/8" ? "127.*" : e === "172.16.0.0/12" ? "172.16.*" : e))
          .join(";");
        for (const [name, type, value] of [
          ["ProxyEnable", "REG_DWORD", cfg.enabled ? "1" : "0"],
          ["ProxyServer", "REG_SZ", server],
          ["ProxyOverride", "REG_SZ", override],
        ]) {
          const r = await exec("reg.exe", [
            "add", INTERNET_SETTINGS_KEY, "/v", name, "/t", type, "/d", value, "/f",
          ]);
          if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `reg 退出码 ${r.code}`);
        }
        return { ok: true };
      }
      if (platform === "darwin") {
        const service = "Wi-Fi";
        const setCmd =
          cfg.type === "socks5" ? "-setsocksfirewallproxy" : "-setwebproxy";
        const stateCmd =
          cfg.type === "socks5" ? "-setsocksfirewallproxystate" : "-setwebproxystate";
        let r = await exec("/usr/sbin/networksetup", [setCmd, service, cfg.host, String(cfg.port)]);
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || "networksetup 失败");
        r = await exec("/usr/sbin/networksetup", [stateCmd, service, cfg.enabled ? "on" : "off"]);
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || "networksetup 失败");
        r = await exec("/usr/sbin/networksetup", ["-setproxybypassdomains", service, ...cfg.bypass]);
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || "networksetup 失败");
        return { ok: true };
      }
      return { ok: false, error: "这个系统暂不支持由 TwinLink 改系统代理，请在系统网络设置里手动填" };
    } catch (e) {
      return { ok: false, error: `没改成功（${e.message}）。可能要管理员权限，或在系统网络设置里手动填。` };
    }
  }

  return {
    get: () => publicUserProxy(load()),
    raw: () => load(),
    save,
    test,
    fetchFor,
    applyToSystem,
  };
}
