/**
 * 访问控制：绑定地址、访问码（token）、Host/Origin 检查。
 *
 * - 默认只绑 127.0.0.1，本机模式 token 可选（设了 TWINLINK_TOKEN 就校验）。
 * - TWINLINK_LAN=1 时绑 0.0.0.0 且必须有访问码：未设 TWINLINK_TOKEN
 *   则随机生成 6 位数字访问码，由入口打印，局域网设备凭码访问。
 * - API 校验 header `x-twinlink-token` 或查询参数 `?token=`（<img> 场景）。
 * - 静态页面本身不设防（前端包里没有秘密），页面拿到 ?token= 后存起来带头请求 API。
 *
 * 另外两道防线针对「本机浏览器被恶意网站当跳板」：
 * - 本机模式校验 Host 头必须是回环地址，挡 DNS rebinding；
 * - Origin 头若存在，其主机名必须是回环或与 Host 一致，挡跨站 POST。
 *   （JSON 接口还要求 Content-Type: application/json，跨站简单请求过不了预检。）
 */
import crypto from "node:crypto";

/** 解析环境变量得到 { lan, token, generated }。token 为 null 表示不校验。 */
export function resolveAuth(env = process.env) {
  const lan = env.TWINLINK_LAN === "1" || env.TWINLINK_LAN === "true";
  let token =
    typeof env.TWINLINK_TOKEN === "string" && env.TWINLINK_TOKEN.trim()
      ? env.TWINLINK_TOKEN.trim()
      : null;
  let generated = false;
  if (lan && !token) {
    token = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
    generated = true;
  }
  return { lan, token, generated };
}

/** 常量时间比较：先哈希再比，避免长度与前缀时序泄漏。 */
export function tokenMatches(provided, expected) {
  if (typeof provided !== "string" || typeof expected !== "string") return false;
  if (!provided || !expected) return false;
  const a = crypto.createHash("sha256").update(provided).digest();
  const b = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

/** 从请求头或查询参数取 token（头优先）。 */
export function requestToken(req, url) {
  const header = req.headers?.["x-twinlink-token"];
  if (typeof header === "string" && header) return header;
  return url?.searchParams?.get("token") ?? null;
}

/** token 为 null（本机未设码）时放行；否则必须匹配。 */
export function isAuthorized(req, url, token) {
  if (!token) return true;
  return tokenMatches(requestToken(req, url), token);
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/** 从 Host 头取主机名（去掉端口，IPv6 保留方括号形式）。 */
export function hostNameOf(hostHeader) {
  if (typeof hostHeader !== "string" || !hostHeader.trim()) return "";
  const host = hostHeader.trim();
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    return end >= 0 ? host.slice(0, end + 1).toLowerCase() : host.toLowerCase();
  }
  return host.split(":")[0].toLowerCase();
}

export function isLoopbackHost(hostname) {
  return LOOPBACK_HOSTS.has(String(hostname).toLowerCase());
}

/**
 * 本机模式下 Host 必须是回环地址（防 DNS rebinding 把恶意域名指到 127.0.0.1）。
 * 局域网模式下 Host 是本机局域网 IP，不做限制，靠访问码把关。
 */
export function hostAllowed(req, { lan }) {
  if (lan) return true;
  return isLoopbackHost(hostNameOf(req.headers?.host));
}

/**
 * Origin 检查：无 Origin（curl、同源 GET 等）放行；
 * 有 Origin 时其主机名须为回环（本机开发/页面）或与 Host 主机名一致（局域网页面）。
 */
export function originAllowed(req) {
  const origin = req.headers?.origin;
  if (!origin) return true;
  let originHost;
  try {
    originHost = new URL(origin).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (isLoopbackHost(originHost) || originHost === "::1") return true;
  return originHost === hostNameOf(req.headers?.host).replace(/^\[|\]$/g, "");
}
