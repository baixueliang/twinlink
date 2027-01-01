/**
 * Windows 系统代理读取解析与「局域网直连」绕过列表（纯函数）。
 *
 * 数据源：注册表 HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings
 * （ProxyEnable / ProxyServer / ProxyOverride），经 reg.exe 读写。
 * HKCU 无需管理员权限；写入后广播设置变更由后端负责（WinInet 刷新）。
 *
 * 注意 Windows 的 ProxyOverride 不支持 CIDR，局域网段用通配写法：
 * 192.168.*、10.*、172.16.*–172.31.*，外加 <local>（不含点的主机名直连）。
 */
import type { DiagItem, ProxyState } from "./types";

export const INTERNET_SETTINGS_KEY =
  "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";

/** 局域网直连应包含的绕过条目。 */
export const LAN_BYPASS: readonly string[] = [
  "<local>",
  "localhost",
  "127.*",
  "192.168.*",
  "10.*",
  ...Array.from({ length: 16 }, (_, i) => `172.${16 + i}.*`),
];

export const regQueryProxyArgs = (): string[] => ["query", INTERNET_SETTINGS_KEY];

export const regSetOverrideArgs = (overrideValue: string): string[] => [
  "add",
  INTERNET_SETTINGS_KEY,
  "/v",
  "ProxyOverride",
  "/t",
  "REG_SZ",
  "/d",
  overrideValue,
  "/f",
];

/** 解析 `reg query ...Internet Settings` 输出。缺失的键按未启用/空处理。 */
export function parseRegProxy(output: string): ProxyState {
  let enabled = false;
  let server = "";
  let override: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    const m = /^\s+(ProxyEnable|ProxyServer|ProxyOverride)\s+REG_\w+\s*(.*)$/.exec(line);
    if (!m) continue;
    const [, name, valueRaw] = m;
    const value = (valueRaw ?? "").trim();
    if (name === "ProxyEnable") {
      // REG_DWORD 显示为 0x1 / 0x0
      enabled = /0x0*1\b/i.test(value) || value === "1";
    } else if (name === "ProxyServer") {
      server = value;
    } else if (name === "ProxyOverride") {
      override = splitOverride(value);
    }
  }
  return { enabled, server, override };
}

export function splitOverride(value: string): string[] {
  return value
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** 现有绕过列表里还缺哪些局域网条目（大小写不敏感）。 */
export function missingLanBypass(override: string[]): string[] {
  const have = new Set(override.map((s) => s.toLowerCase()));
  return LAN_BYPASS.filter((entry) => !have.has(entry.toLowerCase()));
}

/** 合并：保留用户已有条目（顺序不变），把缺失的局域网条目补到末尾。 */
export function mergeLanBypass(override: string[]): string[] {
  return [...override, ...missingLanBypass(override)];
}

export const joinOverride = (entries: string[]): string => entries.join(";");

export function proxyDescription(proxy: ProxyState): string {
  if (!proxy.enabled) return "系统代理未开启（直连）";
  return proxy.server ? `代理开着 · ${proxy.server}` : "代理开着（未读到地址）";
}

export interface DiagnosticsInput {
  adbFound: boolean;
  scrcpyFound: boolean;
  deviceConnected: boolean;
  deviceUnauthorized: boolean;
  proxy: ProxyState | null;
  /** TUN 挡路区分（可选：给了才追加那一项，旧调用不回归） */
  tun?: TunDiagnosisInput;
}

/** 只读连接诊断：逐项打勾/打叉并给出下一步动作。 */
export function buildDiagnostics(input: DiagnosticsInput): DiagItem[] {
  const items: DiagItem[] = [];
  items.push(
    input.adbFound
      ? { ok: true, text: "adb 工具已就绪" }
      : { ok: false, text: "没找到 adb — 重新安装 TwinLink，或在设置里指定 adb.exe 路径" },
  );
  items.push(
    input.scrcpyFound
      ? { ok: true, text: "scrcpy 投屏工具已就绪" }
      : { ok: false, text: "没找到 scrcpy — 重新安装 TwinLink，或在设置里指定 scrcpy.exe 路径" },
  );
  if (input.deviceConnected) {
    items.push({ ok: true, text: "adb 已发现手机并连接正常" });
  } else if (input.deviceUnauthorized) {
    items.push({ ok: false, text: "手机已插上但未授权 — 在手机上点「允许 USB 调试」" });
  } else {
    items.push({
      ok: false,
      text: "adb 还没发现手机 — 开无线调试扫码/配对，或插 USB 数据线",
    });
  }
  if (input.proxy) {
    if (!input.proxy.enabled) {
      items.push({ ok: true, text: "系统代理未开启，局域网直连不受影响" });
    } else {
      const missing = missingLanBypass(input.proxy.override);
      items.push(
        missing.length === 0
          ? { ok: true, text: "代理绕过列表已含局域网段，局域网走直连" }
          : {
              ok: false,
              text: `代理绕过列表缺 ${missing.length} 项局域网段，点「局域网直连」补齐（否则连手机可能被代理拦）`,
            },
      );
    }
  } else {
    items.push({ ok: false, text: "没读到系统代理设置（注册表读取失败）" });
  }
  if (input.tun) {
    items.push(tunDiagnosisItem(classifyTunBlock(input.tun), input.tun));
  }
  return items;
}

/* ---------------- 用户可配置代理（设置页，默认关） ----------------
 * 只影响 TwinLink 自己的联网（伴侣通道请求），不改系统代理；
 * 改系统代理是单独按钮、弹确认后才写。密码不进前端持久化：
 * Windows 存凭据管理器，网页版存后端本地配置文件（权限收紧）。
 * 局域网默认直连（绕过列表），手机在局域网时不绕代理。
 */

export type UserProxyType = "http" | "socks5";

export interface UserProxyConfig {
  enabled: boolean;
  type: UserProxyType;
  host: string;
  port: number;
  username: string;
  /** 后端是否已存密码（明文永不回前端） */
  hasPassword: boolean;
  /** 绕过列表：局域网默认直连，可增删 */
  bypass: string[];
}

export const DEFAULT_PROXY_BYPASS: string[] = [
  "localhost",
  "127.0.0.0/8",
  "192.168.0.0/16",
  "10.0.0.0/8",
  "172.16.0.0/12",
  "*.local",
  "<local>",
];

export const DEFAULT_USER_PROXY: UserProxyConfig = {
  enabled: false,
  type: "http",
  host: "",
  port: 7897,
  username: "",
  hasPassword: false,
  bypass: [...DEFAULT_PROXY_BYPASS],
};

/** 防御式解析后端返回的代理配置：坏字段回退默认，绝不抛错。 */
export function normalizeUserProxy(raw: unknown): UserProxyConfig {
  if (!raw || typeof raw !== "object") return structuredClone(DEFAULT_USER_PROXY);
  const d = raw as Record<string, unknown>;
  const bypass = Array.isArray(d.bypass)
    ? normalizeBypass(d.bypass.map((s) => String(s)))
    : [...DEFAULT_PROXY_BYPASS];
  return {
    enabled: d.enabled === true,
    type: d.type === "socks5" ? "socks5" : "http",
    host: typeof d.host === "string" ? d.host.trim() : "",
    port:
      typeof d.port === "number" && d.port >= 1 && d.port <= 65535
        ? Math.floor(d.port)
        : DEFAULT_USER_PROXY.port,
    username: typeof d.username === "string" ? d.username : "",
    hasPassword: d.hasPassword === true,
    bypass: bypass.length ? bypass : [...DEFAULT_PROXY_BYPASS],
  };
}

/** 保存前校验：关着时不拦（可以先填后开），开着必须有合法地址端口。 */
export function validateUserProxy(cfg: UserProxyConfig): string | null {
  if (!cfg.enabled) return null;
  if (!cfg.host.trim()) return "先填代理地址（例如 127.0.0.1）";
  if (!/^[A-Za-z0-9._-]+$/.test(cfg.host.trim())) return "代理地址格式不对（只填主机名或 IP，不带 http://）";
  if (!Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535)
    return "代理端口应在 1–65535 之间";
  return null;
}

export function normalizeBypass(entries: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of entries) {
    const entry = raw.trim();
    if (!entry || seen.has(entry.toLowerCase())) continue;
    seen.add(entry.toLowerCase());
    out.push(entry);
  }
  return out.slice(0, 100);
}

export function addBypass(entries: string[], entry: string): string[] {
  const trimmed = entry.trim();
  if (!trimmed) return normalizeBypass(entries);
  return normalizeBypass([...entries, trimmed]);
}

export function removeBypass(entries: string[], entry: string): string[] {
  return entries.filter((e) => e.toLowerCase() !== entry.trim().toLowerCase());
}

const ipv4ToInt = (ip: string): number | null => {
  const parts = ip.split(".");
  if (parts.length !== 4 || parts.some((p) => !/^\d+$/.test(p) || Number(p) > 255)) return null;
  return parts.reduce((acc, p) => acc * 256 + Number(p), 0);
};

function bypassEntryMatches(entry: string, host: string): boolean {
  const e = entry.trim().toLowerCase();
  const h = host.trim().toLowerCase();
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

/** 目标主机是否走直连（命中绕过列表）。局域网手机默认命中，不绕代理。 */
export function shouldBypass(host: string, bypass: string[]): boolean {
  return bypass.some((entry) => bypassEntryMatches(entry, host));
}

/**
 * 从系统代理 server 串解析可导入的配置（检测到系统代理时一键导入）。
 * 认：host:port、http://host:port、socks5://host:port、
 * Windows 的 http=host:port;https=...;socks=host:port 复合写法。
 */
export function parseSystemProxyServer(
  server: string,
): { type: UserProxyType; host: string; port: number } | null {
  const s = server.trim();
  if (!s) return null;
  const pick = (value: string, type: UserProxyType) => {
    const m = /^(?:(https?|socks5?):\/\/)?(?:[^@/]+@)?([A-Za-z0-9._-]+):(\d{1,5})$/.exec(
      value.trim(),
    );
    if (!m) return null;
    const port = Number(m[3]);
    if (port < 1 || port > 65535) return null;
    return {
      type: m[1]?.startsWith("socks") ? ("socks5" as const) : type,
      host: m[2] ?? "",
      port,
    };
  };
  if (s.includes("=")) {
    const parts = Object.fromEntries(
      s
        .split(";")
        .map((p) => p.split("=").map((x) => x.trim()))
        .filter((p) => p.length === 2),
    ) as Record<string, string>;
    if (parts.socks) return pick(parts.socks, "socks5");
    if (parts.http) return pick(parts.http, "http");
    if (parts.https) return pick(parts.https, "http");
    return null;
  }
  return pick(s, "http");
}

export function userProxySummary(cfg: UserProxyConfig): string {
  if (!cfg.enabled) return "TwinLink 代理关着（直连）";
  return `TwinLink 代理开着 · ${cfg.type === "socks5" ? "SOCKS5" : "HTTP"} ${cfg.host}:${cfg.port}`;
}

/* ---------------- TUN 必开场景：检测、区分挡路、直连规则 ----------------
 * 背景（2026-12-31 真机坑）：代理软件开 TUN/虚拟网卡时，局域网连接会被
 * 绕走（adb connect 报 No route to host、配对 protocol fault），系统代理
 * 绕过列表管不住 TUN——绕过列表齐全也照样连不上。另一坑是 macOS 本地
 * 网络权限挡 adb（ping/nc 通、adb 不通）。两种挡路修法完全不同，诊断
 * 必须分清：TUN 挡路靠在代理软件里加局域网直连规则（下面三份现成文本
 * 一键复制），权限挡路靠去系统设置授权。本节全是纯函数：探针信号由各端
 * 只读采集（路由表/网卡列表，绝不 TCP 探测手机配对端口），这里只判定。
 */

/** TUN 探针信号（各端只读采集；null 表示没查到/查不了，不下结论）。 */
export interface TunProbe {
  /** 虚拟网卡名（utun3 / Clash TUN / Wintun / WireGuard 等），空数组=没检测到 */
  tunInterfaces: string[];
  /** 到局域网（手机所在网段）的路由是否走虚拟网卡；null=未知 */
  lanRouteViaTun: boolean | null;
  /** 局域网路由实际走的网卡名（人话展示用） */
  lanRouteInterface: string | null;
  /** 默认路由是否走虚拟网卡（TUN 开着的旁证，本身不等于挡路） */
  defaultRouteViaTun: boolean | null;
}

export type TunPlatform = "mac" | "windows" | "other";

/** 挡路判定：ok 已连通 / tun 确定 TUN 挡 / tunLikely 很像 TUN 挡 /
 *  localPermission 更像本地网络权限（Windows 为防火墙/网络类型）挡 /
 *  either 两者都可能（信号不足，给先后顺序）/ unknown 没查到足够信号。 */
export type TunVerdict =
  | "ok"
  | "tun"
  | "tunLikely"
  | "localPermission"
  | "either"
  | "unknown";

export interface TunDiagnosisInput {
  platform: TunPlatform;
  probe: TunProbe | null;
  /** 已有手机连通（投屏或同步任一通道通） */
  deviceConnected: boolean;
  /** 局域网发现（mDNS/扫描）能否看到手机；null=还没扫/未知 */
  mdnsSeesPhone: boolean | null;
  /** 系统代理绕过列表是否已含全部局域网段；null=未知 */
  bypassComplete: boolean | null;
}

/**
 * 区分 TUN 挡路 vs 本地网络权限挡路。判定顺序（证据强度从高到低）：
 * 1. 已连通 → ok（TUN 开着也不挡，或直连规则已生效）。
 * 2. 局域网路由明确走虚拟网卡 → tun（路由表实锤，权限再对也没用）。
 * 3. 有虚拟网卡 + 能发现手机但连不上 + 绕过列表已齐全 → tunLikely
 *    （发现走组播能通、单播连接被绕走，且系统绕过列表已排除嫌疑）。
 * 4. 局域网路由明确走物理网卡（TUN 没绕局域网）却发现不了手机 →
 *    localPermission（macOS 本地网络权限 / Windows 防火墙更可疑）。
 * 5. 没检测到虚拟网卡却发现不了手机 → localPermission（先查权限；
 *    文案带条件：手机确实同 Wi-Fi 且无线调试开着时才成立）。
 * 6. 有虚拟网卡但路由未知、也发现不了手机 → either（先授权、再加规则）。
 * 其余信号不足 → unknown，只给排查顺序不乱下结论。
 */
export function classifyTunBlock(input: TunDiagnosisInput): TunVerdict {
  const { probe } = input;
  if (input.deviceConnected) return "ok";
  if (!probe) return "unknown";
  const hasTun = probe.tunInterfaces.length > 0;
  if (probe.lanRouteViaTun === true) return "tun";
  if (
    hasTun &&
    input.mdnsSeesPhone === true &&
    input.bypassComplete === true
  ) {
    return "tunLikely";
  }
  if (probe.lanRouteViaTun === false && input.mdnsSeesPhone === false) {
    return "localPermission";
  }
  if (!hasTun && input.mdnsSeesPhone === false) return "localPermission";
  if (hasTun && input.mdnsSeesPhone === false) return "either";
  if (hasTun && input.mdnsSeesPhone === true) return "tunLikely";
  return "unknown";
}

/** 本地权限那一步的人话（按平台给准确入口）。 */
export function localPermissionStep(platform: TunPlatform): string {
  if (platform === "mac") {
    return "打开「系统设置 > 隐私与安全性 > 本地网络」，把 TwinLink 的开关打开（列表里没有就先回 TwinLink 点一次「扫描手机」，系统会弹窗问，点允许）；改完回 TwinLink 点「重新检测」";
  }
  if (platform === "windows") {
    return "打开「设置 > 网络和 Internet」，确认当前 Wi-Fi 是「专用网络」而不是「公用网络」；再到「Windows 安全中心 > 防火墙和网络保护 > 允许应用通过防火墙」里把 TwinLink 勾上；改完回 TwinLink 点「重新检测」";
  }
  return "确认系统防火墙/本地网络权限已允许 TwinLink 访问局域网，改完回 TwinLink 点「重新检测」";
}

/** 判定 → 诊断项（人话：是什么挡路 + 下一步点哪里）。 */
export function tunDiagnosisItem(
  verdict: TunVerdict,
  input: TunDiagnosisInput,
): DiagItem {
  const tunNames = input.probe?.tunInterfaces.join("、") || "虚拟网卡";
  switch (verdict) {
    case "ok":
      return input.probe && input.probe.tunInterfaces.length > 0
        ? {
            ok: true,
            text: `虚拟网卡（${tunNames}）开着，但手机已连通 — TUN 没挡路，直连规则已生效或本来就不绕局域网，不用改`,
          }
        : { ok: true, text: "手机已连通，没被代理/TUN 挡路" };
    case "tun":
      return {
        ok: false,
        text: `是代理 TUN 挡路：去局域网的路由走的是虚拟网卡（${input.probe?.lanRouteInterface ?? tunNames}），系统代理绕过列表管不住它，补了也没用。下一步：不用关 TUN — 点下面「复制 Clash 规则」（Surge 选 Surge 版，其他软件选通用版），按下面步骤粘进代理软件并重载，再回这里点「重新检测」`,
      };
    case "tunLikely":
      return {
        ok: false,
        text: `很像代理 TUN 挡路：能发现手机却连不上，且系统代理绕过列表已齐全（绕过列表管不住 TUN），虚拟网卡 ${tunNames} 在运行。下一步：不用关 TUN — 点下面「复制 Clash 规则」（Surge 选 Surge 版，其他软件选通用版），按下面步骤粘进代理软件并重载，再回这里点「重新检测」`,
      };
    case "localPermission":
      return {
        ok: false,
        text:
          input.platform === "windows"
            ? `更像 Windows 防火墙/网络类型挡路（没查到 TUN 绕走局域网的证据）。下一步：${localPermissionStep(input.platform)}。若手机和电脑确实同一 Wi-Fi、无线调试开着还扫不到，再按下面 TUN 步骤给代理软件加局域网直连规则`
            : `更像 macOS 本地网络权限挡路（没查到 TUN 绕走局域网的证据；这种挡路 ping 得通、就是连不上）。下一步：${localPermissionStep(input.platform)}。若手机和电脑确实同一 Wi-Fi、无线调试开着还扫不到，再按下面 TUN 步骤给代理软件加局域网直连规则`,
      };
    case "either":
      return {
        ok: false,
        text: `虚拟网卡（${tunNames}）开着，但暂时分不清是 TUN 挡路还是本地网络权限挡路。按顺序来：先${localPermissionStep(input.platform)}；还扫不到手机，再点下面「复制 Clash 规则」按步骤给代理软件加局域网直连规则，重载后回这里点「重新检测」`,
      };
    case "unknown":
      return {
        ok: false,
        text: "还没查清是不是 TUN 挡路（探针信号不足）。下一步：确认手机与电脑同一 Wi-Fi、无线调试开着，点「扫描手机」；扫得到却连不上，多半是 TUN 挡路，按下面步骤加直连规则；扫不到先查本地网络权限",
      };
  }
}

/** 局域网直连网段（私网三段 + 本机 + *.local），三份规则共用。 */
export const LAN_DIRECT_CIDRS: readonly string[] = [
  "192.168.0.0/16",
  "10.0.0.0/8",
  "172.16.0.0/12",
  "127.0.0.0/8",
];

/**
 * Clash / Mihomo（含 Clash Verge、FlClash 等）直连规则。
 * 粘到配置的 rules: 下面、所有其他规则最前面（必须排在 MATCH 前面）；
 * 已有 rules: 就只粘带「-」的行，不要重复写 rules:。
 */
export const CLASH_LAN_RULES: string = [
  "rules:",
  ...LAN_DIRECT_CIDRS.map((cidr) => `  - IP-CIDR,${cidr},DIRECT,no-resolve`),
  "  - DOMAIN-SUFFIX,local,DIRECT",
  "  - DOMAIN,localhost,DIRECT",
].join("\n");

/** Surge 直连规则：粘到配置 [Rule] 段最前面（排在 FINAL 前面）。 */
export const SURGE_LAN_RULES: string = [
  "[Rule]",
  ...LAN_DIRECT_CIDRS.map((cidr) => `IP-CIDR,${cidr},DIRECT,no-resolve`),
  "DOMAIN-SUFFIX,local,DIRECT",
  "DOMAIN,localhost,DIRECT",
].join("\n");

/** 通用版：一行一段，粘到其他代理软件的「绕过/直连/不走代理」列表里。 */
export const GENERIC_LAN_RULES: string = [
  ...LAN_DIRECT_CIDRS,
  "*.local",
  "localhost",
].join("\n");

export type LanRuleFormat = "clash" | "surge" | "generic";

export const LAN_RULE_FORMATS: readonly {
  id: LanRuleFormat;
  label: string;
  text: string;
}[] = [
  { id: "clash", label: "复制 Clash 规则", text: CLASH_LAN_RULES },
  { id: "surge", label: "复制 Surge 规则", text: SURGE_LAN_RULES },
  { id: "generic", label: "复制通用版", text: GENERIC_LAN_RULES },
];

/**
 * 小白步骤（诊断页直接展示；完整图文版见 docs/tun-guide.md）。
 * 每步说清点哪里、复制什么、粘到哪、怎么验证。
 */
export const TUN_GUIDE_STEPS: readonly string[] = [
  "第 1 步：在 TwinLink 点「运行诊断」。如果提示「代理 TUN 挡路」，不用关 TUN，照下面加直连规则；如果提示「本地网络权限挡路」，先按那条提示去系统设置授权，不用加规则。",
  "第 2 步：看你用的代理软件点对应按钮复制规则：Clash / Clash Verge / FlClash 点「复制 Clash 规则」；Surge 点「复制 Surge 规则」；其他软件点「复制通用版」。",
  "第 3 步（Clash）：打开代理软件，进「配置/订阅」里你正在用的那份配置，点编辑（小铅笔图标）。找到 rules: 这一行，把复制的内容粘到它下面、所有规则的最前面。配置里已经有 rules: 的，只粘带「-」的那几行，不要再写一遍 rules:；没有 rules: 的整段粘在文件最后。粘完保存。",
  "第 3 步（Surge）：打开 Surge，进「配置」编辑正在用的配置，找到 [Rule] 段，把复制的规则粘到 [Rule] 下面最前面（排在 FINAL 前面；已有 [Rule] 就只粘规则行）。保存。",
  "第 3 步（其他软件）：打开代理软件设置，找「局域网直连 / 绕过代理 / 不走代理的地址」这类选项，把通用版一行一段粘进去，保存。找不到就找「规则」页，加一条「局域网网段 → 直连（DIRECT）」。",
  "第 4 步：让规则生效：Clash 保存后回到首页点一次「重新加载配置」（或切换一下配置再切回来）；Surge 保存后点「重载配置」。只保存不重载，规则不生效。",
  "第 5 步：回 TwinLink 点「重新检测」（或「扫描手机」）。能扫到手机、点连接能连上，就是通了；诊断里那条 TUN 提示会变成绿色。",
  "第 6 步：还不通就按顺序查：（1） 规则是不是粘在最前面（排在 MATCH/FINAL 后面等于没加）；（2） 保存后有没有重载；（3） 手机和电脑是不是同一 Wi-Fi、手机 VPN 关没关；（4） 诊断提示若变成「本地网络权限挡路」，去系统设置授权后再重新检测。",
];

/* -------- Windows 探针解析（route print -4 + ipconfig 原文） -------- */

const TUN_ADAPTER_HINT =
  /(clash|mihomo|wintun|wireguard|tun|tap|surge|sing-box|v2ray|xray|nekoray|hiddify|tailscale|zerotier|openvpn)/i;

/** ipconfig 原文 → 适配器名 → IPv4 地址列表。 */
export function parseIpconfigAdapters(
  text: string,
): { name: string; ipv4: string[] }[] {
  const adapters: { name: string; ipv4: string[] }[] = [];
  let current: { name: string; ipv4: string[] } | null = null;
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const head = /^\S.*adapter\s+(.+):\s*$/i.exec(line) ??
      /^(\S.*):\s*$/.exec(line.trimEnd());
    if (head && !/^\s/.test(line)) {
      current = { name: (head[1] ?? "").trim(), ipv4: [] };
      adapters.push(current);
      continue;
    }
    const ip = /IPv4[^:]*:\s*(\d+\.\d+\.\d+\.\d+)/i.exec(line);
    if (ip && current) current.ipv4.push(ip[1] ?? "");
  }
  return adapters.filter((a) => a.name);
}

/**
 * route print -4 原文 + ipconfig 原文 → TUN 探针。
 * 判定：虚拟适配器（名字含 Clash/Wintun/WireGuard/TUN 等）的 IPv4 集合；
 * 路由表里私网网段（192.168/10/172.16-31 的网段路由）走虚拟适配器 IP
 * → lanRouteViaTun=true；走物理适配器 → false；查不到 → null。
 * 0.0.0.0/0 与拆分默认路由（0.0.0.0/1、128.0.0.0/1）走虚拟适配器只作
 * defaultRouteViaTun 旁证，不单独判挡路（局域网网段路由更具体会优先）。
 */
export function parseWindowsTunProbe(
  routePrint: string,
  ipconfig: string,
): TunProbe {
  const adapters = parseIpconfigAdapters(ipconfig);
  const tunAdapters = adapters.filter((a) => TUN_ADAPTER_HINT.test(a.name));
  const tunIps = new Set(tunAdapters.flatMap((a) => a.ipv4));
  const nameByIp = new Map<string, string>();
  for (const a of adapters) for (const ip of a.ipv4) nameByIp.set(ip, a.name);

  let lanRouteViaTun: boolean | null = null;
  let lanRouteInterface: string | null = null;
  let defaultRouteViaTun: boolean | null = null;
  for (const line of String(routePrint ?? "").split(/\r?\n/)) {
    const m =
      /^\s*(\d+\.\d+\.\d+\.\d+)\s+(\d+\.\d+\.\d+\.\d+)\s+(\S+)\s+(\d+\.\d+\.\d+\.\d+)\s+\d+\s*$/.exec(
        line,
      );
    if (!m) continue;
    const [, dest, mask, , ifaceIp] = m as unknown as [
      string, string, string, string, string,
    ];
    const viaTun = tunIps.has(ifaceIp);
    const isDefault =
      (dest === "0.0.0.0" && (mask === "0.0.0.0" || mask === "128.0.0.0")) ||
      (dest === "128.0.0.0" && mask === "128.0.0.0");
    if (isDefault) {
      if (viaTun) defaultRouteViaTun = true;
      else if (defaultRouteViaTun === null) defaultRouteViaTun = false;
      continue;
    }
    // 私网网段路由（掩码不是 /32 主机路由）：局域网实际走哪张卡看它。
    const privateDest =
      dest.startsWith("192.168.") ||
      dest.startsWith("10.") ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(dest);
    if (privateDest && mask !== "255.255.255.255") {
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

/** 后端/桥返回的探针防御式归一化（坏字段回退 null，不抛错）。 */
export function normalizeTunProbe(raw: unknown): TunProbe | null {
  if (!raw || typeof raw !== "object") return null;
  const d = raw as Record<string, unknown>;
  const boolOrNull = (v: unknown): boolean | null =>
    v === true ? true : v === false ? false : null;
  return {
    tunInterfaces: Array.isArray(d.tunInterfaces)
      ? d.tunInterfaces.map((s) => String(s)).filter(Boolean)
      : [],
    lanRouteViaTun: boolOrNull(d.lanRouteViaTun),
    lanRouteInterface:
      typeof d.lanRouteInterface === "string" && d.lanRouteInterface
        ? d.lanRouteInterface
        : null,
    defaultRouteViaTun: boolOrNull(d.defaultRouteViaTun),
  };
}
