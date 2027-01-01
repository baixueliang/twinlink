/**
 * 与本地服务后端的桥（网页版）：所有副作用（跑 adb/scrcpy、读系统代理、
 * 文件选择/上传）都收在这里，UI 与纯逻辑模块不直接发请求。
 *
 * 本文件源自 windows/src/lib/bridge.ts 复用：导出签名与 Windows 版保持一致，
 * 内部实现由 Tauri invoke 改为 fetch 本地 Node 服务的 /api/* 接口，
 * 因此同一套界面可在 macOS / Windows 上由本地服务托管运行。
 *
 * 鉴权：页面 URL 带 ?token= 时存入 sessionStorage 并从地址栏抹掉，
 * 之后所有 API 请求带 x-twinlink-token 头；<img> 等无法带头的场景
 * （fileSrc）改用 ?token= 查询参数。
 */
import type { AgentAccessInfo } from "./agent";
import type { DiscoveredPhone } from "./discovery";
import type { PairingCodeStatus, PairingEvent } from "./pairing";
import { normalizeSyncSettings, type PhoneNotification, type SyncSettings } from "./sync";
import {
  normalizeTunProbe,
  normalizeUserProxy,
  type TunProbe,
  type UserProxyConfig,
} from "./proxy";
import type { CommandResult, ProxyState, ToolStatus } from "./types";
import type { CompanionApkInfo } from "./companion-download";

/** 平台标记：界面据此分热点等平台差异（网页版只引导手动连热点）。 */
export const PLATFORM: "windows" | "web" = "web";

/** 网页版不是 Tauri 环境：app.ts 的 Tauri 专属分支据此跳过。 */
export const isTauri = (): boolean => false;

/* ---------------- 鉴权 token ---------------- */

const TOKEN_KEY = "twinlink.token";
let cachedToken: string | null = null;

function readToken(): string | null {
  if (cachedToken) return cachedToken;
  try {
    cachedToken = sessionStorage.getItem(TOKEN_KEY);
  } catch {
    cachedToken = null;
  }
  return cachedToken;
}

/** 启动时把 URL 里的 ?token= 收进 sessionStorage，避免 token 留在地址栏/历史里。 */
function captureTokenFromUrl(): void {
  if (typeof window === "undefined") return;
  try {
    const url = new URL(window.location.href);
    const token = url.searchParams.get("token");
    if (!token) return;
    sessionStorage.setItem(TOKEN_KEY, token);
    cachedToken = token;
    url.searchParams.delete("token");
    window.history.replaceState(null, "", url.toString());
  } catch {
    // sessionStorage 不可用时保留 URL 里的 token，不强行抹掉。
  }
}
captureTokenFromUrl();

/* ---------------- HTTP 基础 ---------------- */

async function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  const token = readToken();
  if (token) headers.set("x-twinlink-token", token);
  const res = await fetch(path, { ...init, headers });
  if (!res.ok) {
    let message = `本地服务请求失败（HTTP ${res.status}）`;
    try {
      const data = (await res.clone().json()) as { error?: unknown };
      if (typeof data.error === "string" && data.error) message = data.error;
    } catch {
      // 非 JSON 错误响应：保留上面的通用提示。
    }
    throw new Error(message);
  }
  return res;
}

async function apiJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await apiFetch(path, init);
  return (await res.json()) as T;
}

function postJson<T>(path: string, body: unknown): Promise<T> {
  return apiJson<T>(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** 只关心成功/失败的 POST：容忍后端返回空体或 { ok: true }。 */
async function postVoid(path: string, body: unknown): Promise<void> {
  await apiFetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/* ---------------- 工具与命令 ---------------- */

export async function toolStatus(
  adbConfigured: string,
  scrcpyConfigured: string,
): Promise<ToolStatus> {
  const qs = new URLSearchParams({ adb: adbConfigured, scrcpy: scrcpyConfigured });
  return apiJson<ToolStatus>(`/api/tool-status?${qs.toString()}`);
}

/** 跑一条外部命令（后端做程序白名单校验与超时 kill）。 */
export async function runCommand(
  program: string,
  args: string[],
  timeoutMs = 30_000,
): Promise<CommandResult> {
  return postJson<CommandResult>("/api/run", { program, args, timeoutMs });
}

export async function startScrcpy(
  program: string,
  args: string[],
  adbPath: string | null,
  serial?: string,
): Promise<void> {
  await postVoid("/api/scrcpy/start", { program, args, adbPath, serial });
}

/** 优雅停止 scrcpy；带 serial 只停那台（多设备独立投屏），不带停全部。 */
export async function stopScrcpy(serial?: string): Promise<void> {
  await postVoid("/api/scrcpy/stop", serial ? { serial } : {});
}

export async function scrcpyRunning(serial?: string): Promise<boolean> {
  const qs = serial ? `?serial=${encodeURIComponent(serial)}` : "";
  const data = await apiJson<boolean | { running?: unknown }>(`/api/scrcpy/running${qs}`);
  return typeof data === "boolean" ? data : data.running === true;
}

/** 正在投屏的 serial 列表（多设备状态同步；原生+自建会话合并）。 */
export async function scrcpyRunningSerials(): Promise<string[]> {
  const data = await apiJson<{ serials?: unknown }>("/api/scrcpy/running");
  return Array.isArray(data.serials) ? data.serials.map(String) : [];
}

/* ---------------- 自建一体投屏（真嵌入：WS 推 H.264 + WebCodecs） ---------------- */

export interface EmbeddedMirrorOptions {
  serial: string;
  quality: string;
  adbPath: string | null;
  scrcpyPath: string | null;
  stayAwake: boolean;
  screenOff: boolean;
  clipboardSync: boolean;
}

/**
 * 登记自建投屏会话（后端校验 adb/随包 scrcpy-server，缺了同步报错）。
 * 真正推流在观看窗连上 mirrorStreamUrl 的 WS 后才启动。
 */
export async function startEmbeddedMirror(options: EmbeddedMirrorOptions): Promise<void> {
  await postVoid("/api/mirror/start", options);
}

/** 注销自建投屏会话并停流。 */
export async function stopEmbeddedMirror(serial: string): Promise<void> {
  await postVoid("/api/mirror/stop", { serial });
}

/**
 * 自建推流 WS 地址。WS 不能带自定义头，访问码走查询参数
 * （与 fileSrc 同口径；后端校验同 API，LAN 无码不推流）。
 */
export function mirrorStreamUrl(serial: string): string {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const token = readToken();
  const qs = new URLSearchParams({ serial });
  if (token) qs.set("token", token);
  return `${protocol}//${window.location.host}/api/mirror/stream?${qs.toString()}`;
}

/** 在系统文件管理器里定位文件（访达 / 资源管理器由后端按平台处理）。 */
export async function revealInExplorer(path: string): Promise<void> {
  await postVoid("/api/reveal", { path });
}

export async function prepareDir(path: string): Promise<void> {
  await postVoid("/api/prepare-dir", { path });
}

/* ---------------- 本机目录与路径拼接 ---------------- */

export interface KnownDirs {
  desktop: string;
  downloads: string;
  cache: string;
}

let cachedDirs: KnownDirs | null = null;

export async function knownDirs(): Promise<KnownDirs> {
  cachedDirs = await apiJson<KnownDirs>("/api/dirs");
  return cachedDirs;
}

/** 按后端 dirs 返回的路径风格判断分隔符：含反斜杠用 \，否则 /。 */
function pathSeparator(parts: string[]): string {
  const reference = cachedDirs
    ? `${cachedDirs.desktop}${cachedDirs.downloads}${cachedDirs.cache}`
    : parts.join("");
  return reference.includes("\\") ? "\\" : "/";
}

/** 纯拼接：不做规范化，只处理段间多余的分隔符（保留根目录的尾分隔符）。 */
export const joinPath = async (...parts: string[]): Promise<string> => {
  const sep = pathSeparator(parts);
  const cleaned = parts.filter((p) => p !== "");
  if (cleaned.length === 0) return "";
  let result = cleaned[0] ?? "";
  for (const part of cleaned.slice(1)) {
    const left = result.replace(/[\\/]+$/, "");
    const right = part.replace(/^[\\/]+/, "");
    result = left === "" ? `${sep}${right}` : `${left}${sep}${right}`;
  }
  return result;
};

/** 本机文件在页面里的可访问 URL（缩略图等）；img 无法带头，token 走查询参数。 */
export const fileSrc = (path: string): string => {
  const token = readToken();
  const base = `/api/file?path=${encodeURIComponent(path)}`;
  return token ? `${base}&token=${encodeURIComponent(token)}` : base;
};

/* ---------------- 剪贴板 ---------------- */

export async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    return;
  } catch {
    // 非安全上下文或权限被拒时降级到 textarea + execCommand。
  }
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.append(textarea);
  textarea.select();
  try {
    if (!document.execCommand("copy")) throw new Error("复制失败，请手动复制");
  } finally {
    textarea.remove();
  }
}

/* ---------------- 文件选择与上传 ---------------- */

/** 上传单个文件到本地服务，返回它在电脑上的路径。空文件不上传、不落盘。 */
export async function uploadFile(file: File): Promise<string> {
  if (file.size <= 0) throw new Error(`「${file.name}」是空文件（0 字节），没有发送`);
  const { path } = await apiJson<{ path: string }>("/api/upload", {
    method: "POST",
    headers: {
      "content-type": "application/octet-stream",
      "x-filename": encodeURIComponent(file.name),
    },
    body: file,
  });
  return path;
}

/** 选文件（多选，任意类型），逐个上传到本地服务后返回服务器路径；取消返回空数组。 */
export async function pickFiles(extensions?: string[]): Promise<string[]> {
  const files = await pickLocalFiles(extensions);
  const paths: string[] = [];
  for (const file of files) paths.push(await uploadFile(file));
  return paths;
}

/** 发图片入口：accept=image/* 多选，与 Windows 版图片过滤对齐。 */
export async function pickImages(): Promise<string[]> {
  const files = await pickLocalFiles(undefined, "image/*");
  const paths: string[] = [];
  for (const file of files) paths.push(await uploadFile(file));
  return paths;
}

function pickLocalFiles(extensions?: string[], accept?: string): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    if (accept) {
      input.accept = accept;
    } else if (extensions?.length) {
      input.accept = extensions.map((ext) => `.${ext.replace(/^\./, "")}`).join(",");
    }
    input.style.display = "none";
    let settled = false;
    const finish = (files: File[]): void => {
      if (settled) return;
      settled = true;
      input.remove();
      resolve(files);
    };
    input.addEventListener("change", () => finish([...(input.files ?? [])]));
    input.addEventListener("cancel", () => finish([]));
    document.body.append(input);
    input.click();
  });
}

/* ---------------- 系统代理（后端按平台处理） ---------------- */

/** 后端 override 可能是数组或分隔字符串，统一成 ProxyState 的 string[]。 */
function normalizeProxy(raw: unknown): ProxyState | null {
  if (!raw || typeof raw !== "object") return null;
  const data = raw as {
    enabled?: unknown;
    server?: unknown;
    override?: unknown;
    platform?: unknown;
  };
  const override = Array.isArray(data.override)
    ? data.override.map((s) => String(s)).filter(Boolean)
    : typeof data.override === "string"
      ? data.override
          .split(/[;,]/)
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
  return {
    enabled: data.enabled === true,
    server: typeof data.server === "string" ? data.server : "",
    override,
    platform: typeof data.platform === "string" ? data.platform : undefined,
  };
}

/** 读本机系统代理；读不到（后端不支持/失败）返回 null，诊断区据此提示。 */
export async function proxyState(): Promise<ProxyState | null> {
  try {
    return normalizeProxy(await apiJson<unknown>("/api/proxy"));
  } catch {
    return null;
  }
}

/**
 * TUN 探针（只读）：后端查虚拟网卡与局域网路由，区分 TUN 挡路 vs
 * 本地网络权限挡路。读不到返回 { probe: null }，诊断如实说信号不足。
 */
export async function tunProbe(): Promise<{
  probe: TunProbe | null;
  platform: string;
}> {
  try {
    const data = await apiJson<{ probe?: unknown; platform?: unknown }>(
      "/api/proxy/tun-probe",
    );
    return {
      probe: normalizeTunProbe(data.probe),
      platform: typeof data.platform === "string" ? data.platform : "",
    };
  } catch {
    return { probe: null, platform: "" };
  }
}

export interface LanBypassResult {
  ok: boolean;
  /** 补齐后回读的代理状态；后端没回读到时为 null。 */
  proxy: ProxyState | null;
  /** 回读后仍缺的局域网绕过条目。 */
  missing: string[];
  error?: string;
}

/** 一键局域网直连：由后端补齐绕过列表并回读验证。 */
export async function applyLanBypass(): Promise<LanBypassResult> {
  try {
    const data = await postJson<{ ok?: unknown; proxy?: unknown; missing?: unknown }>(
      "/api/proxy/lan-bypass",
      {},
    );
    return {
      ok: data.ok === true,
      proxy: normalizeProxy(data.proxy),
      missing: Array.isArray(data.missing) ? data.missing.map((s) => String(s)) : [],
    };
  } catch (err) {
    return {
      ok: false,
      proxy: null,
      missing: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}


/* ---------------- 用户代理配置 / 热点（本地服务后端） ----------------
 * 代理密码存后端本地配置文件（权限收紧），明文不回前端（只回 hasPassword）；
 * 网页版不能切换系统 Wi-Fi，热点只图文引导手动连、连上自动扫描。 */

export interface UserProxySave extends Omit<UserProxyConfig, "hasPassword"> {
  /** undefined=不改已存密码，""=清除，字符串=设置新密码 */
  password?: string;
}

export interface UserProxyTestResult { ok: boolean; ms?: number; error?: string }
export interface HotspotResult { ok: boolean; message?: string; error?: string }

export async function userProxyGet(): Promise<UserProxyConfig> {
  return normalizeUserProxy(await apiJson<unknown>("/api/user-proxy"));
}

export async function userProxySave(cfg: UserProxySave): Promise<UserProxyConfig> {
  return normalizeUserProxy(await postJson<unknown>("/api/user-proxy", cfg));
}

export async function userProxyTest(cfg: UserProxySave): Promise<UserProxyTestResult> {
  return postJson<UserProxyTestResult>("/api/user-proxy/test", cfg);
}

export async function userProxyApplySystem(): Promise<{ ok: boolean; error?: string }> {
  return postJson<{ ok: boolean; error?: string }>("/api/user-proxy/apply-system", {});
}

/** 网页版不能加入热点：返回引导结果，界面提示手动连后自动扫描。 */
export async function joinHotspot(_ssid: string, _password: string): Promise<HotspotResult> {
  return { ok: false, error: "网页版不能切换系统 Wi-Fi，请按引导手动连接热点" };
}

/* ---------------- 伴侣通道：自动发现 / connect-request / 设置同步 ---------------- */

export interface CompanionPhone {
  host: string;
  port: number;
  token: string;
}

export interface CompanionEvents {
  notifications: PhoneNotification[];
  clipboard: string[];
  settings: SyncSettings | null;
  pairings: PairingEvent[];
}

export interface PairingCodeInfo {
  code: string;
  expiresAt: number;
  name: string;
  host: string;
  port: number;
}

/** mDNS 浏览 _twinlink._tcp（后端自实现组播查询）；发现不到带 note 说明，可手动输入 IP。 */
export async function discoverPhones(): Promise<{ phones: DiscoveredPhone[]; note: string }> {
  const data = await apiJson<{ phones?: unknown; note?: unknown }>("/api/discover");
  const phones = Array.isArray(data.phones)
    ? data.phones
        .filter(
          (p): p is DiscoveredPhone =>
            Boolean(p) && typeof p === "object" && typeof (p as DiscoveredPhone).host === "string",
        )
        .map((p) => ({ name: String(p.name ?? "Android 手机"), host: p.host, port: Number(p.port) || 49322 }))
    : [];
  return { phones, note: typeof data.note === "string" ? data.note : "" };
}

/** 向手机发 connect-request，等手机确认（后端等最长 65 秒）。返回原始 status/body 供纯逻辑解析。 */
export async function connectRequestPhone(
  host: string,
  port: number,
  desktopName: string,
): Promise<{ status: number; body: unknown }> {
  return postJson<{ status: number; body: unknown }>("/api/companion/connect-request", {
    host,
    port,
    desktopName,
  });
}

/** 已配对设备登记项（带身份，同机重配替换旧 token、不占名额）。 */
export interface CompanionDeviceRegistration {
  token: string;
  deviceId: string;
  phoneName: string;
  phoneHost: string;
  phonePort: number;
}

/**
 * 登记已配对设备，手机回连桌面 /v1/* 时后端据此校验并落盘。
 * 默认合并（启动登记不清服务端恢复的记录）；authoritative=true
 * 以该列表为准撤销（解除配对后用）。
 */
export async function registerCompanionTokens(
  devices: CompanionDeviceRegistration[],
  authoritative = false,
): Promise<void> {
  await postVoid("/api/companion/tokens", { devices, authoritative });
}

/** 服务端已配对记录回读（重启恢复/前端本地记录丢失时合并回列表）。 */
export async function fetchCompanionDevices(): Promise<CompanionDeviceRegistration[]> {
  const data = await apiJson<{ devices?: unknown }>("/api/companion/devices");
  if (!Array.isArray(data.devices)) return [];
  return data.devices
    .filter((d): d is Record<string, unknown> => Boolean(d) && typeof d === "object")
    .map((d) => ({
      token: typeof d.token === "string" ? d.token : "",
      deviceId: typeof d.deviceId === "string" ? d.deviceId : "",
      phoneName: typeof d.phoneName === "string" && d.phoneName ? d.phoneName : "Android 手机",
      phoneHost: typeof d.phoneHost === "string" ? d.phoneHost : "",
      phonePort: typeof d.phonePort === "number" ? d.phonePort : 49322,
    }))
    .filter((d) => d.token);
}

/** 配对码状态回读：过期/已用服务端自动换新码，作废如实回 voided。 */
export async function getPairingCodeStatus(): Promise<PairingCodeStatus> {
  return apiJson<PairingCodeStatus>("/api/companion/pairing-code");
}

/** 桌面改设置后更新后端副本（手机 GET /v1/settings 读到的就是它）。 */
export async function setLocalSyncSettings(settings: SyncSettings): Promise<void> {
  await postVoid("/api/companion/settings", { settings });
}

/** 把设置推送到手机 POST /v1/settings（需 token）。 */
export async function pushSyncSettings(phone: CompanionPhone, settings: SyncSettings): Promise<SyncSettings> {
  const data = await postJson<{ settings?: unknown }>("/api/companion/push-settings", {
    ...phone,
    settings,
  });
  return normalizeSyncSettings(data.settings ?? settings);
}

export async function fetchSyncSettings(phone: CompanionPhone): Promise<SyncSettings> {
  const data = await postJson<{ settings?: unknown }>("/api/companion/fetch-settings", { ...phone });
  return normalizeSyncSettings(data.settings);
}

/** 桌面剪贴板文本发手机 POST /v1/clipboard（方向开关由调用方把关）。 */
export async function sendClipboardToPhone(phone: CompanionPhone, text: string): Promise<void> {
  await postVoid("/api/companion/clipboard", { ...phone, text });
}

/** 找手机响铃：POST 手机 /v1/ring（闹钟通道真播放，静音也出声）。 */
export async function ringPhone(
  phone: CompanionPhone,
  action: "start" | "stop",
  seconds = 30,
): Promise<void> {
  await postVoid("/api/companion/ring", { ...phone, action, seconds });
}

/** 取走手机推来的通知/剪贴板/设置变更（drain）。 */
export async function pollCompanionEvents(): Promise<CompanionEvents> {
  const data = await apiJson<{
    notifications?: unknown;
    clipboard?: unknown;
    settings?: unknown;
    pairings?: unknown;
  }>("/api/companion/events");
  return {
    notifications: Array.isArray(data.notifications)
      ? (data.notifications as PhoneNotification[])
      : [],
    clipboard: Array.isArray(data.clipboard) ? data.clipboard.map(String) : [],
    settings: data.settings ? normalizeSyncSettings(data.settings) : null,
    pairings: Array.isArray(data.pairings) ? (data.pairings as PairingEvent[]) : [],
  };
}

/** 生成/刷新配对码（6 位/5 分钟/一次性），前端拼二维码 JSON 展示供手机扫。 */
export async function getPairingCode(desktopName: string): Promise<PairingCodeInfo> {
  return postJson<PairingCodeInfo>("/api/companion/pairing-code", { desktopName });
}

/* ---------------- 手机 App 随包 APK：一键推送安装 / 下载入口 ----------------
 * APK 随网页版包带（web/companion/），后端解析路径并跑 adb install -r
 * （前端不传 APK 路径，防任意文件安装）；下载入口经后端流式下发。 */

/** 随包 APK 是否在、路径与大小（连接页卡片展示 + 主按钮可用性）。 */
export async function companionApkInfo(): Promise<CompanionApkInfo> {
  return apiJson<CompanionApkInfo>("/api/companion/apk-info");
}

/** 投屏通道已通时一键推送：后端 adb -s <serial> install -r 随包 APK。 */
export async function installCompanionApk(
  serial: string,
  adbPath: string,
): Promise<CommandResult> {
  return postJson<CommandResult>("/api/companion/install-apk", { serial, adbPath });
}

/** 下载入口（网页版）：把随包 APK 下载到电脑，可拷走手动装。 */
export async function downloadCompanionApk(): Promise<void> {
  const info = await companionApkInfo();
  if (!info.available) throw new Error("随包 APK 没找到，安装包不完整");
  const token = readToken();
  const a = document.createElement("a");
  a.href = `/api/companion/apk${token ? `?token=${encodeURIComponent(token)}` : ""}`;
  a.download = info.fileName;
  document.body.append(a);
  a.click();
  a.remove();
}

/* ---------------- 剪贴板读取（粘贴二维码/双向同步） ---------------- */

/** 读剪贴板文本；浏览器需安全上下文+权限，失败返回 null（不抛，调用方提示手动粘贴）。 */
export async function readClipboardText(): Promise<string | null> {
  try {
    return await navigator.clipboard.readText();
  } catch {
    return null;
  }
}

/** 读剪贴板图片为 File；无图/无权限返回 null。Ctrl+V 粘贴事件是另一条路（见 app.ts）。 */
export async function readClipboardImage(): Promise<File | null> {
  try {
    const items = await navigator.clipboard.read();
    for (const item of items) {
      const type = item.types.find((t) => t.startsWith("image/"));
      if (type) {
        const blob = await item.getType(type);
        return new File([blob], `粘贴图片.${type.split("/")[1] ?? "png"}`, { type });
      }
    }
  } catch {
    /* 权限/上下文不允许 */
  }
  return null;
}

/** 把内存文件落到电脑临时位置，返回路径（网页版=上传本地服务）。 */
export async function saveIncomingFile(file: File): Promise<string> {
  return uploadFile(file);
}

/** 本机文件字节数（传图对账用）；拿不到返回 null，不拦发送。 */
export async function localFileSize(path: string): Promise<number | null> {
  try {
    const { size } = await apiJson<{ size: number | null }>("/api/file-size", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path }),
    });
    return typeof size === "number" && Number.isFinite(size) && size >= 0 ? size : null;
  } catch {
    return null;
  }
}

/* ---------------- Agent 接入（协议服务管理） ---------------- */

/** Agent 接入信息：API 地址/token/独立服务状态/skill 路径。 */
export async function agentInfo(): Promise<AgentAccessInfo> {
  return apiJson<AgentAccessInfo>("/api/agent/info");
}

export async function agentResetToken(): Promise<{ ok: boolean; token?: string; error?: string }> {
  return postJson("/api/agent/reset-token", {});
}

export async function agentStart(): Promise<{ ok: boolean; running: boolean; error?: string }> {
  return postJson("/api/agent/start", {});
}

export async function agentStop(): Promise<{ ok: boolean; running: boolean; error?: string }> {
  return postJson("/api/agent/stop", {});
}

/* ---------------- 独立投屏窗口（浏览器弹窗，第七批） ----------------
 * 网页端同规格一体窗口：window.open 弹窗渲染 ?mirror=1 页面，
 * 与主页面用 BroadcastChannel 互发状态/动作。弹窗被浏览器拦截或
 * 用户关掉弹窗（投屏继续）时返回 false，主页面回退页内同规格面板，
 * 点面板上的「弹出」才再开；停投屏/切原生时关弹窗并清关闭记忆。 */
import {
  encodeMirrorWindowState,
  MIRROR_WINDOW_HEIGHT,
  MIRROR_WINDOW_WIDTH,
  type MirrorWindowAction,
  type MirrorWindowState,
} from "./controls";

type MirrorChannelMessage =
  | { kind: "action"; action: MirrorWindowAction }
  | { kind: "state"; state: MirrorWindowState };

let mirrorPopup: Window | null = null;
let mirrorPopupDismissed = false;
let mirrorPopupSuppressDismiss = false;
let mirrorPopupClosedCb: (() => void) | null = null;
let mirrorChannel: BroadcastChannel | null = null;
let mirrorPopupWatcher: number | null = null;

/** 盯弹窗是否被用户关掉：关了立刻通知主页面回退页内一体窗（画面不丢）。 */
function watchMirrorPopup(): void {
  if (mirrorPopupWatcher !== null) return;
  mirrorPopupWatcher = window.setInterval(() => {
    if (!mirrorPopup || mirrorPopup.closed) {
      if (mirrorPopupWatcher !== null) window.clearInterval(mirrorPopupWatcher);
      mirrorPopupWatcher = null;
      if (mirrorPopup?.closed && !mirrorPopupSuppressDismiss && !mirrorPopupDismissed) {
        mirrorPopupDismissed = true;
        mirrorPopupClosedCb?.();
      }
    }
  }, 500);
}

function getMirrorChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === "undefined") return null;
  mirrorChannel ??= new BroadcastChannel("twinlink-mirror");
  return mirrorChannel;
}

export function onMirrorWindowClosed(cb: () => void): void {
  mirrorPopupClosedCb = cb;
}

/** 打开/确保投屏弹窗在显示；false 表示用页内面板回退（被拦截/用户已关）。 */
export async function openMirrorWindow(
  state: MirrorWindowState,
  opts: { reopen?: boolean } = {},
): Promise<boolean> {
  if (opts.reopen) mirrorPopupDismissed = false;
  if (mirrorPopup && !mirrorPopup.closed) {
    updateMirrorWindow(state);
    watchMirrorPopup();
    return true;
  }
  if (mirrorPopup && mirrorPopup.closed && !mirrorPopupSuppressDismiss && !opts.reopen) {
    // 用户自己关了弹窗：记住，不在轮询重渲染时反复弹，主页面回退页内面板。
    if (!mirrorPopupDismissed) {
      mirrorPopupDismissed = true;
      mirrorPopupClosedCb?.();
    }
    return false;
  }
  if (mirrorPopupDismissed && !opts.reopen) return false;
  // 访问码随 URL 带给弹窗（弹窗页启动时收进 sessionStorage 并抹掉地址栏），
  // 保证推流 WS 鉴权拿到码，不依赖 sessionStorage 是否被浏览器复制。
  const token = readToken();
  const url =
    `${window.location.pathname}?mirror=1&state=${encodeMirrorWindowState(state)}` +
    (token ? `&token=${encodeURIComponent(token)}` : "");
  const popup = window.open(
    url,
    "twinlink-mirror",
    `width=${MIRROR_WINDOW_WIDTH},height=${MIRROR_WINDOW_HEIGHT},menubar=no,toolbar=no,location=no,status=no`,
  );
  if (!popup) return false; // 被浏览器拦截：页内面板回退
  mirrorPopup = popup;
  mirrorPopupSuppressDismiss = false;
  watchMirrorPopup();
  return true;
}

/** 主页面 → 投屏弹窗推送最新状态。 */
export function updateMirrorWindow(state: MirrorWindowState): void {
  getMirrorChannel()?.postMessage({ kind: "state", state } satisfies MirrorChannelMessage);
}

/** 主页面关投屏弹窗（停投屏/切原生）：清掉「用户已关」记忆。 */
export async function closeMirrorWindow(): Promise<void> {
  mirrorPopupDismissed = false;
  mirrorPopupSuppressDismiss = true;
  if (mirrorPopup && !mirrorPopup.closed) mirrorPopup.close();
  mirrorPopup = null;
}

/** 主页面接收投屏弹窗动作（控制/停投屏/切设备/就绪）。 */
export function onMirrorAction(cb: (action: MirrorWindowAction) => void): void {
  const channel = getMirrorChannel();
  if (!channel) return;
  channel.addEventListener("message", (event: MessageEvent<MirrorChannelMessage>) => {
    if (event.data?.kind === "action") cb(event.data.action);
  });
}

/** 投屏弹窗 → 主页面发动作。 */
export function sendMirrorAction(action: MirrorWindowAction): void {
  getMirrorChannel()?.postMessage({ kind: "action", action } satisfies MirrorChannelMessage);
}

/** 投屏弹窗接收主页面状态推送。 */
export function onMirrorState(cb: (state: MirrorWindowState) => void): void {
  const channel = getMirrorChannel();
  if (!channel) return;
  channel.addEventListener("message", (event: MessageEvent<MirrorChannelMessage>) => {
    if (event.data?.kind === "state") cb(event.data.state);
  });
}

/** 投屏弹窗全屏切换（作用于弹窗本身）。 */
export async function toggleMirrorFullscreen(): Promise<void> {
  if (document.fullscreenElement) await document.exitFullscreen();
  else await document.documentElement.requestFullscreen();
}

/** 投屏弹窗自己关自己（关控制窗、投屏继续）。 */
export async function closeMirrorWindowSelf(): Promise<void> {
  window.close();
}
