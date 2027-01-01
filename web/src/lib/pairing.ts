/**
 * 电脑端配对二维码协议（纯逻辑，可单测）。
 *
 * 二维码 JSON 定死：{"app":"twinlink","v":1,"role":"desktop","name","host",
 * "port":49321,"code":"6位5分钟一次性"}。手机扫后 POST 电脑 /v1/pair
 * {"code","phoneName","phoneHost","phonePort"} -> 200 {"token","desktopName"}，
 * 失败 401（码不对/过期/已用/失败次数超限）/ 403（非局域网/配对已满 4 台）。
 * receiver 校验：5 分钟过期、一次性、失败 5 次作废、仅局域网、配对上限 4。
 */

export const PAIRING_PORT = 49321;
export const PAIRING_CODE_TTL_MS = 5 * 60 * 1000;
export const PAIRING_MAX_ATTEMPTS = 5;
export const PAIRING_MAX_DEVICES = 4;

export interface PairingQrPayload {
  app: "twinlink";
  v: 1;
  role: "desktop";
  name: string;
  host: string;
  port: number;
  code: string;
}

export function buildPairingQrPayload(input: {
  name: string;
  host: string;
  port?: number;
  code: string;
}): PairingQrPayload {
  return {
    app: "twinlink",
    v: 1,
    role: "desktop",
    name: input.name.trim() || "TwinLink 电脑",
    host: input.host.trim(),
    port: input.port ?? PAIRING_PORT,
    code: input.code,
  };
}

export const pairingQrText = (payload: PairingQrPayload): string => JSON.stringify(payload);

export const isPairingCodeFormat = (code: unknown): code is string =>
  typeof code === "string" && /^\d{6}$/.test(code);

/** 仅局域网：私有 IPv4 / 回环 / 链路本地；IPv6 回环与唯一本地/链路本地。 */
export function isLanAddress(ip: string): boolean {
  const s = ip.trim().toLowerCase().replace(/^::ffff:/, "");
  if (s === "::1" || s.startsWith("fe80:") || s.startsWith("fc") || s.startsWith("fd")) {
    return s.includes(":");
  }
  const parts = s.split(".");
  if (parts.length !== 4 || parts.some((p) => !/^\d+$/.test(p) || Number(p) > 255)) return false;
  const [a, b] = parts.map(Number) as [number, number, number, number];
  return (
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254)
  );
}

export interface PairingCodeState {
  code: string;
  expiresAt: number;
  attempts: number;
  used: boolean;
}

export type PairingVerdict =
  | { ok: true }
  | { ok: false; status: 401 | 403; reason: string };

/**
 * 配对码校验状态机（后端 receiver 与单测共用语义；后端各自实现同一规则）：
 * 非局域网 403、配对满 403；无码/过期/已用/失败达上限 401；
 * 码不对记一次失败，满 5 次作废。
 */
export function verifyPairingAttempt(
  state: PairingCodeState | null,
  input: {
    code: unknown;
    remoteIp: string;
    pairedCount: number;
    now: number;
    /** 同机重配（deviceId/host 命中已有记录）：满员不挡、不占新名额 */
    knownDevice?: boolean;
  },
): { verdict: PairingVerdict; state: PairingCodeState | null } {
  if (!isLanAddress(input.remoteIp)) {
    return { verdict: { ok: false, status: 403, reason: "仅局域网内可配对" }, state };
  }
  if (!input.knownDevice && input.pairedCount >= PAIRING_MAX_DEVICES) {
    return { verdict: { ok: false, status: 403, reason: "配对已满 4 台" }, state };
  }
  if (!state || state.used || input.now > state.expiresAt) {
    return { verdict: { ok: false, status: 401, reason: "配对码已过期或已使用，请刷新二维码" }, state };
  }
  if (state.attempts >= PAIRING_MAX_ATTEMPTS) {
    return { verdict: { ok: false, status: 401, reason: "配对码失败次数过多，已作废，请刷新二维码" }, state };
  }
  if (!isPairingCodeFormat(input.code) || input.code !== state.code) {
    const attempts = state.attempts + 1;
    return {
      verdict: {
        ok: false,
        status: 401,
        reason:
          attempts >= PAIRING_MAX_ATTEMPTS
            ? "配对码失败次数过多，已作废，请刷新二维码"
            : "配对码不对",
      },
      state: { ...state, attempts },
    };
  }
  return { verdict: { ok: true }, state: { ...state, used: true } };
}

/** 配对成功事件（receiver 入队，前端轮询取走后加入已配对列表）。 */
export interface PairingEvent {
  token: string;
  /** 手机稳定身份（旧版 App 不带，空串）；同机重配靠它认、不占名额 */
  deviceId?: string;
  phoneName: string;
  phoneHost: string;
  phonePort: number;
}

/** 配对 token 定死 32 字节 -> 64 位小写 hex（与安卓 isValidTokenFormat 一致）。 */
export const PAIRING_TOKEN_HEX_LENGTH = 64;
export const isValidPairingToken = (token: unknown): token is string =>
  typeof token === "string" && /^[0-9a-f]{64}$/.test(token);

/** 服务端配对码状态回读（GET pairing-code / companion_pairing_status）。 */
export interface PairingCodeStatus {
  active: boolean;
  /** active | expired | used | voided（失败 5 次作废）| none */
  reason: string;
  code?: string;
  expiresAt?: number;
  remainingMs?: number;
  attemptsLeft?: number;
  /** 本次回读时服务端是否刚自动换了新码（过期/已用） */
  refreshed?: boolean;
  name: string;
  host: string;
  port: number;
}

export type PairingStatusAction =
  | { kind: "show"; code: string; expiresAt: number }
  | { kind: "voided"; message: string }
  | { kind: "none"; message: string };

/**
 * 前端按服务端回读决定展示：active 显示服务端码（可能已被自动刷新，
 * 与本地旧码不同也以服务端为准）；voided 如实提示手动刷新、不展示旧码
 * 冒充可用；其余无码提示生成。
 */
export function pairingStatusAction(status: PairingCodeStatus): PairingStatusAction {
  if (status.active && status.code && typeof status.expiresAt === "number") {
    return { kind: "show", code: status.code, expiresAt: status.expiresAt };
  }
  if (status.reason === "voided") {
    return { kind: "voided", message: "配对失败次数过多，配对码已作废，点刷新换新码" };
  }
  return { kind: "none", message: "配对码已过期，正在换新码…" };
}
