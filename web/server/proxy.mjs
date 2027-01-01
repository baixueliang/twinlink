/**
 * 系统代理读取与「局域网直连」绕过列表。
 *
 * - macOS：networksetup -getwebproxy / -getsocksfirewallproxy /
 *   -getproxybypassdomains Wi-Fi 读取，-setproxybypassdomains 写入
 *   （与 macOS 版 App 同一套命令与局域网段列表）。
 * - Windows：reg query/add HKCU Internet Settings 的
 *   ProxyEnable / ProxyServer / ProxyOverride（与 Windows 版同一套解析）。
 *   注意 Windows 的 ProxyOverride 不支持 CIDR，局域网段用通配写法
 *   192.168.*、10.*、172.16.*–172.31.*，外加 <local>。
 *   写注册表后无法从 Node 广播 WinInet 刷新，新连接会读到新值，
 *   已打开的个别应用可能需要重启——如实写在 README，不假装全生效。
 * - Linux：暂不支持，返回 enabled:false 并带 note 说明。
 *
 * 解析函数都是纯函数（导出供单测）；服务层 exec 可注入，单测不碰真系统设置。
 */
import { runRaw } from "./runner.mjs";

/** macOS 局域网绕过条目（CIDR 写法，与 macOS 版 LAN_BYPASS 一致）。 */
export const LAN_BYPASS_MAC = [
  "192.168.0.0/16",
  "10.0.0.0/8",
  "172.16.0.0/12",
  "*.local",
  "<local>",
];

/** Windows 局域网绕过条目（通配写法，与 Windows 版 LAN_BYPASS 一致）。 */
export const LAN_BYPASS_WINDOWS = [
  "<local>",
  "localhost",
  "127.*",
  "192.168.*",
  "10.*",
  ...Array.from({ length: 16 }, (_, i) => `172.${16 + i}.*`),
];

export function lanBypassFor(platform) {
  if (platform === "darwin") return LAN_BYPASS_MAC;
  if (platform === "win32") return LAN_BYPASS_WINDOWS;
  return [];
}

/* ---------------- 纯解析函数 ---------------- */

/**
 * 解析 networksetup -getwebproxy / -getsocksfirewallproxy 输出：
 *   Enabled: Yes
 *   Server: 127.0.0.1
 *   Port: 7897
 *   Authenticated Proxy Enabled: 0
 */
export function parseNetworksetupProxy(text) {
  let enabled = false;
  let server = "";
  let port = "";
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("Enabled:")) {
      enabled = /:\s*yes/i.test(trimmed);
    } else if (trimmed.startsWith("Server:")) {
      server = trimmed.slice("Server:".length).trim();
    } else if (trimmed.startsWith("Port:")) {
      port = trimmed.slice("Port:".length).trim();
    }
  }
  const address = server ? (port && port !== "0" ? `${server}:${port}` : server) : "";
  return { enabled, server: address };
}

/**
 * 解析 networksetup -getproxybypassdomains 输出：每行一个条目；
 * 没有条目时输出 "There aren't any bypass domains set on Wi-Fi."。
 */
export function parseMacBypass(text) {
  return String(text ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.includes("aren't any"));
}

/** 合并 macOS 三路输出为统一的 { enabled, server, override }。 */
export function parseMacProxy({ web = "", socks = "", bypass = "" } = {}) {
  const webProxy = parseNetworksetupProxy(web);
  const socksProxy = parseNetworksetupProxy(socks);
  const enabled = webProxy.enabled || socksProxy.enabled;
  const server =
    webProxy.enabled && webProxy.server
      ? webProxy.server
      : socksProxy.enabled
        ? socksProxy.server
        : webProxy.server || socksProxy.server;
  return { enabled, server, override: parseMacBypass(bypass) };
}

export const INTERNET_SETTINGS_KEY =
  "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";

/** 解析 `reg query ...Internet Settings` 输出。缺失的键按未启用/空处理。 */
export function parseWindowsProxy(output) {
  let enabled = false;
  let server = "";
  let override = [];
  for (const line of String(output ?? "").split(/\r?\n/)) {
    const m = /^\s+(ProxyEnable|ProxyServer|ProxyOverride)\s+REG_\w+\s*(.*)$/.exec(line);
    if (!m) continue;
    const [, name, valueRaw] = m;
    const value = (valueRaw ?? "").trim();
    if (name === "ProxyEnable") {
      enabled = /0x0*1\b/i.test(value) || value === "1";
    } else if (name === "ProxyServer") {
      server = value;
    } else if (name === "ProxyOverride") {
      override = splitOverride(value);
    }
  }
  return { enabled, server, override };
}

export function splitOverride(value) {
  return String(value ?? "")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** 现有绕过列表里还缺哪些局域网条目（按平台列表，大小写不敏感）。 */
export function missingLanBypass(override, platform) {
  const have = new Set((override ?? []).map((s) => s.toLowerCase()));
  return lanBypassFor(platform).filter((entry) => !have.has(entry.toLowerCase()));
}

/** 合并：保留用户已有条目（顺序不变、去重），缺失的局域网条目补到末尾。 */
export function mergeLanBypass(override, platform) {
  const seen = new Set();
  const merged = [];
  for (const entry of override ?? []) {
    const key = entry.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(entry);
  }
  for (const entry of missingLanBypass(merged, platform)) merged.push(entry);
  return merged;
}

/* ---------------- 服务层 ---------------- */

const NETWORKSETUP = "/usr/sbin/networksetup";
const LINUX_NOTE =
  "Linux 暂不支持读取/修改系统代理，请在系统网络设置里把局域网段加入代理绕过列表";

/**
 * 代理服务。exec(program, args) 须 resolve { code, stdout, stderr }，
 * 默认走 runner.runRaw；单测注入假 exec，不碰真系统设置。
 * service 为 macOS 网络服务名，默认 Wi-Fi（与 macOS 版一致）。
 */
export function createProxyService({
  platform = process.platform,
  exec = (program, args) => runRaw(program, args, { timeoutMs: 10_000 }),
  service = "Wi-Fi",
} = {}) {
  function withMeta(proxy) {
    return {
      ...proxy,
      platform,
      missing: missingLanBypass(proxy.override, platform),
    };
  }

  async function getProxy() {
    if (platform === "darwin") {
      const [web, socks, bypass] = await Promise.all([
        exec(NETWORKSETUP, ["-getwebproxy", service]),
        exec(NETWORKSETUP, ["-getsocksfirewallproxy", service]),
        exec(NETWORKSETUP, ["-getproxybypassdomains", service]),
      ]);
      const failed = [web, socks, bypass].find((r) => r.code !== 0);
      if (failed) {
        throw new Error(
          `读取系统代理失败（networksetup ${service}）：${(failed.stderr || failed.stdout).trim() || "未知错误"}。若网络服务不叫 ${service}，请在系统设置里确认名称。`,
        );
      }
      return withMeta(
        parseMacProxy({ web: web.stdout, socks: socks.stdout, bypass: bypass.stdout }),
      );
    }
    if (platform === "win32") {
      const result = await exec("reg.exe", ["query", INTERNET_SETTINGS_KEY]);
      if (result.code !== 0) {
        throw new Error(
          `读取系统代理失败（reg query）：${(result.stderr || result.stdout).trim() || "未知错误"}`,
        );
      }
      return withMeta(parseWindowsProxy(result.stdout));
    }
    return {
      enabled: false,
      server: "",
      override: [],
      platform,
      missing: [],
      note: LINUX_NOTE,
    };
  }

  /**
   * 把局域网段合并进绕过列表，写后回读验证。
   * 任何失败都返回 { ok:false, proxy, missing, error }，绝不假装成功。
   */
  async function applyLanBypass() {
    if (platform !== "darwin" && platform !== "win32") {
      const proxy = await getProxy();
      return { ok: false, proxy, missing: [], error: LINUX_NOTE };
    }
    let current;
    try {
      current = await getProxy();
    } catch (err) {
      return { ok: false, proxy: null, missing: [], error: err.message };
    }
    const merged = mergeLanBypass(current.override, platform);
    try {
      let write;
      if (platform === "darwin") {
        write = await exec(NETWORKSETUP, ["-setproxybypassdomains", service, ...merged]);
      } else {
        write = await exec("reg.exe", [
          "add",
          INTERNET_SETTINGS_KEY,
          "/v",
          "ProxyOverride",
          "/t",
          "REG_SZ",
          "/d",
          merged.join(";"),
          "/f",
        ]);
      }
      const after = await getProxy();
      const missing = after.missing;
      if (write.code === 0 && missing.length === 0) {
        return { ok: true, proxy: after, missing: [] };
      }
      const detail = (write.stderr || write.stdout || "").trim();
      const hint =
        platform === "darwin"
          ? `改系统网络设置可能要管理员权限：去「系统设置 > 网络 > ${service} > 详细信息 > 代理」手动把局域网段加进绕过列表。`
          : "请检查注册表写入权限，或在「设置 > 网络和 Internet > 代理」里手动把局域网段加进绕过列表。";
      return {
        ok: false,
        proxy: after,
        missing,
        error: `没改成功${detail ? `（${detail}）` : ""}。${hint}`,
      };
    } catch (err) {
      return {
        ok: false,
        proxy: current,
        missing: current.missing,
        error: `没改成功（${err.message}）。`,
      };
    }
  }

  /**
   * TUN 探针（只读）：虚拟网卡 + 局域网路由走哪张卡。
   * 任何一步失败都降级为信号不足（字段 null / 整体 null），不抛错、
   * 不编造结论；判定在前端 classifyTunBlock。
   */
  async function getTunProbe() {
    try {
      if (platform === "darwin") {
        const ifc = await exec("/sbin/ifconfig", []);
        if (ifc.code !== 0) return null;
        const interfaces = parseIfconfig(ifc.stdout);
        const tunInterfaces = interfaces
          .filter((i) => i.ipv4 && isTunInterfaceName(i.name))
          .map((i) => i.name);
        const target = lanProbeTarget(interfaces);
        let lanRouteInterface = null;
        let lanRouteViaTun = null;
        if (target) {
          const route = await exec("/sbin/route", ["-n", "get", target]);
          if (route.code === 0) {
            lanRouteInterface = parseRouteGetInterface(route.stdout);
            if (lanRouteInterface) {
              lanRouteViaTun = isTunInterfaceName(lanRouteInterface);
            }
          }
        }
        // 公网地址只查路由表不发包：默认出口是不是虚拟网卡（旁证）。
        let defaultRouteViaTun = null;
        const pub = await exec("/sbin/route", ["-n", "get", "223.5.5.5"]);
        if (pub.code === 0) {
          const iface = parseRouteGetInterface(pub.stdout);
          if (iface) defaultRouteViaTun = isTunInterfaceName(iface);
        }
        return { tunInterfaces, lanRouteViaTun, lanRouteInterface, defaultRouteViaTun };
      }
      if (platform === "win32") {
        const [route, ipconfig] = await Promise.all([
          exec("route.exe", ["print", "-4"]),
          exec("ipconfig.exe", []),
        ]);
        if (route.code !== 0 || ipconfig.code !== 0) return null;
        return parseWindowsTunProbe(route.stdout, ipconfig.stdout);
      }
      return null;
    } catch {
      return null;
    }
  }

  return { getProxy, applyLanBypass, getTunProbe };
}

/* ---------------- TUN 探针（只读：网卡列表 + 路由查询） ----------------
 * 背景：代理 TUN/虚拟网卡会绕走局域网连接，系统代理绕过列表管不住它；
 * 诊断要分清 TUN 挡路 vs macOS 本地网络权限挡路（见 docs/tun-guide.md）。
 * 这里只采集信号（虚拟网卡、局域网路由走哪张卡），判定在前端纯函数
 * classifyTunBlock。route get 只是查路由表、不发包；绝不 TCP 探测手机
 * 配对/连接端口（一次性握手会被探测吃掉，2026-12-31 真机坑）。
 * 探针失败返回 null（信号不足），绝不编造「没 TUN」。
 */

// 与前端 lib/proxy 同口径（子串匹配）：真机 ninja-tun 这类带前后缀的
// TUN 网卡名也要认出来，只认 ^tun\d*$ 会漏，探针就会误报「没 TUN」。
const TUN_NAME_HINT =
  /(clash|mihomo|wintun|wireguard|tun|tap|surge|sing-box|v2ray|xray|nekoray|hiddify|tailscale|zerotier|openvpn|ninja)/i;

export function isTunInterfaceName(name) {
  return TUN_NAME_HINT.test(String(name ?? "").trim());
}

const isPrivateIpv4 = (ip) =>
  /^192\.168\./.test(ip) ||
  /^10\./.test(ip) ||
  /^172\.(1[6-9]|2\d|3[01])\./.test(ip);

/** macOS ifconfig 原文 → [{ name, ipv4, netmask }]（netmask 统一点分十进制）。 */
export function parseIfconfig(text) {
  const interfaces = [];
  let current = null;
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const head = /^([A-Za-z0-9_.-]+):\s+flags=/.exec(line);
    if (head) {
      current = { name: head[1], ipv4: null, netmask: null };
      interfaces.push(current);
      continue;
    }
    // utun 点对点写法：inet 198.18.0.1 --> 198.18.0.1 netmask 0xfffffffc
    const inet =
      /^\s+inet\s+(\d+\.\d+\.\d+\.\d+)(?:\s+-->\s+\d+\.\d+\.\d+\.\d+)?\s+netmask\s+(\S+)/.exec(
        line,
      );
    if (inet && current && !current.ipv4) {
      current.ipv4 = inet[1];
      const raw = inet[2];
      if (/^0x[0-9a-f]+$/i.test(raw)) {
        const value = parseInt(raw, 16);
        current.netmask = [24, 16, 8, 0]
          .map((shift) => (value >>> shift) & 0xff)
          .join(".");
      } else {
        current.netmask = raw;
      }
    }
  }
  return interfaces;
}

/**
 * 局域网路由探针目标：物理网卡私网地址所在网段的网络地址+1
 * （与本机地址撞了就 +2）。只用来查路由表，不向它发包。
 * 没有物理私网地址返回 null。
 */
export function lanProbeTarget(interfaces) {
  for (const iface of interfaces ?? []) {
    if (!iface.ipv4 || !iface.netmask) continue;
    if (isTunInterfaceName(iface.name)) continue;
    if (!isPrivateIpv4(iface.ipv4)) continue;
    const ip = iface.ipv4.split(".").map(Number);
    const mask = iface.netmask.split(".").map(Number);
    if (ip.length !== 4 || mask.length !== 4) continue;
    const network = ip.map((part, i) => part & mask[i]);
    const target = [...network];
    target[3] += 1;
    if (target.join(".") === iface.ipv4) target[3] += 1;
    return target.join(".");
  }
  return null;
}

/** macOS `route -n get <ip>` 原文 → 出口网卡名，查不到 null。 */
export function parseRouteGetInterface(text) {
  const m = /^\s*interface:\s*(\S+)\s*$/m.exec(String(text ?? ""));
  return m ? m[1] : null;
}

/** Windows ipconfig 原文 → [{ name, ipv4: [] }]（与前端 TS 版同逻辑）。 */
export function parseIpconfigAdapters(text) {
  const adapters = [];
  let current = null;
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const head =
      /^\S.*adapter\s+(.+):\s*$/i.exec(line) ?? /^(\S.*):\s*$/.exec(line.trimEnd());
    if (head && !/^\s/.test(line)) {
      current = { name: head[1].trim(), ipv4: [] };
      adapters.push(current);
      continue;
    }
    const ip = /IPv4[^:]*:\s*(\d+\.\d+\.\d+\.\d+)/i.exec(line);
    if (ip && current) current.ipv4.push(ip[1]);
  }
  return adapters.filter((a) => a.name);
}

/** Windows route print -4 + ipconfig → TUN 探针（与前端 TS 版同逻辑）。 */
export function parseWindowsTunProbe(routePrint, ipconfig) {
  const adapters = parseIpconfigAdapters(ipconfig);
  const tunAdapters = adapters.filter((a) => isTunInterfaceName(a.name));
  const tunIps = new Set(tunAdapters.flatMap((a) => a.ipv4));
  const nameByIp = new Map();
  for (const a of adapters) for (const ip of a.ipv4) nameByIp.set(ip, a.name);

  let lanRouteViaTun = null;
  let lanRouteInterface = null;
  let defaultRouteViaTun = null;
  for (const line of String(routePrint ?? "").split(/\r?\n/)) {
    const m =
      /^\s*(\d+\.\d+\.\d+\.\d+)\s+(\d+\.\d+\.\d+\.\d+)\s+(\S+)\s+(\d+\.\d+\.\d+\.\d+)\s+\d+\s*$/.exec(
        line,
      );
    if (!m) continue;
    const [, dest, mask, , ifaceIp] = m;
    const viaTun = tunIps.has(ifaceIp);
    const isDefault =
      (dest === "0.0.0.0" && (mask === "0.0.0.0" || mask === "128.0.0.0")) ||
      (dest === "128.0.0.0" && mask === "128.0.0.0");
    if (isDefault) {
      if (viaTun) defaultRouteViaTun = true;
      else if (defaultRouteViaTun === null) defaultRouteViaTun = false;
      continue;
    }
    if (isPrivateIpv4(dest) && mask !== "255.255.255.255") {
      if (viaTun) {
        lanRouteViaTun = true;
        lanRouteInterface = nameByIp.get(ifaceIp) ?? ifaceIp;
      } else if (lanRouteViaTun === null) {
        lanRouteViaTun = false;
        lanRouteInterface = nameByIp.get(ifaceIp) ?? ifaceIp;
      }
    }
  }
  return {
    tunInterfaces: tunAdapters.map((a) => a.name),
    lanRouteViaTun,
    lanRouteInterface,
    defaultRouteViaTun,
  };
}
