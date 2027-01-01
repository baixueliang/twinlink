/**
 * 自动发现 + connect-request 协议（纯逻辑，可单测）。
 *
 * 契约：手机广播 mDNS _twinlink._tcp（端口 49322）；桌面 POST
 * http://手机:49322/v1/connect-request {desktopName, desktopHost, desktopPort}，
 * 手机确认后 200 {token, phoneName, phonePort}，拒绝 403，超时 408。
 * 桌面后端做 mDNS 浏览（自实现 UDP 组播查询，见 web/server/discovery.mjs 与
 * windows Rust companion 模块）；浏览不到时手动输入 IP 走同一 connect-request。
 */
import { DEFAULT_PHONE_PORT } from "./devices";

export const TWINLINK_SERVICE = "_twinlink._tcp";

export interface DiscoveredPhone {
  name: string;
  host: string;
  port: number;
}

export interface ConnectRequestPayload {
  desktopName: string;
  desktopHost: string;
  desktopPort: number;
}

export type ConnectRequestOutcome =
  | { ok: true; token: string; phoneName: string; phonePort: number; deviceId: string }
  | { ok: false; status: number; message: string };

export function buildConnectRequest(
  desktopName: string,
  desktopHost: string,
  desktopPort: number,
): ConnectRequestPayload {
  return {
    desktopName: desktopName.trim() || "TwinLink 电脑",
    desktopHost: desktopHost.trim(),
    desktopPort,
  };
}

/** 解析 connect-request 响应：200 取 token；403 拒绝；408/0 超时；其余给中文原因。 */
export function parseConnectResponse(status: number, body: unknown): ConnectRequestOutcome {
  if (status === 200) {
    const d = (body ?? {}) as Record<string, unknown>;
    const token = typeof d.token === "string" ? d.token : "";
    if (!token) return { ok: false, status, message: "手机已确认但没返回 token，请重试" };
    return {
      ok: true,
      token,
      phoneName: typeof d.phoneName === "string" && d.phoneName ? d.phoneName : "Android 手机",
      phonePort:
        typeof d.phonePort === "number" && d.phonePort >= 1 && d.phonePort <= 65535
          ? Math.floor(d.phonePort)
          : DEFAULT_PHONE_PORT,
      deviceId: typeof d.deviceId === "string" ? d.deviceId.trim().toLowerCase() : "",
    };
  }
  if (status === 403) return { ok: false, status, message: "手机上拒绝了连接请求" };
  if (status === 408 || status === 0)
    return { ok: false, status, message: "等手机确认超时，请在手机上点允许后重试" };
  return { ok: false, status, message: `连接请求失败（HTTP ${status}）` };
}

/** 手动输入 IP 校验：IPv4 或主机名，可带 :端口。返回错误文案或 null。 */
export function validatePhoneHost(input: string): string | null {
  const s = input.trim();
  if (!s) return "先输入手机的局域网 IP（手机 TwinLink 里能看到）";
  const m = /^([A-Za-z0-9.-]+)(?::(\d{1,5}))?$/.exec(s);
  if (!m) return "格式应为 IP 或 IP:端口，例如 192.168.1.10";
  const host = m[1] ?? "";
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    if (host.split(".").some((p) => Number(p) > 255)) return "IP 地址不合法";
  } else if (!host.includes(".") && host !== "localhost") {
    return "格式应为 IP 或 IP:端口，例如 192.168.1.10";
  }
  if (m[2] && (Number(m[2]) < 1 || Number(m[2]) > 65535)) return "端口应在 1–65535 之间";
  return null;
}

export function parsePhoneHost(input: string): { host: string; port: number } {
  const s = input.trim();
  const idx = s.lastIndexOf(":");
  if (idx > 0 && /^\d+$/.test(s.slice(idx + 1))) {
    return { host: s.slice(0, idx), port: Number(s.slice(idx + 1)) };
  }
  return { host: s, port: DEFAULT_PHONE_PORT };
}

/** 发现列表去重：同 host 多广播（端口不同也算同一台）只留一条，
 * 优先默认端口 49322、其次有名字的；按名称排序。 */
export function dedupeDiscovered(phones: DiscoveredPhone[]): DiscoveredPhone[] {
  const byHost = new Map<string, DiscoveredPhone>();
  for (const p of phones) {
    if (!p.host) continue;
    const prev = byHost.get(p.host);
    if (
      !prev ||
      (prev.port !== DEFAULT_PHONE_PORT && p.port === DEFAULT_PHONE_PORT) ||
      (prev.port === p.port && !prev.name && p.name)
    )
      byHost.set(p.host, p);
  }
  return [...byHost.values()].sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
}
