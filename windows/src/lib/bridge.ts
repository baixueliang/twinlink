/**
 * 与 Rust 后端的桥：所有副作用（跑 adb/scrcpy、读注册表、文件对话框）都收在这里，
 * UI 与纯逻辑模块不直接碰 Tauri API。浏览器里打开（无 Tauri）时走 mock，
 * 方便纯前端调界面；mock 数据不含任何真实设备信息。
 */
import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { appCacheDir, desktopDir, downloadDir, join } from "@tauri-apps/api/path";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { readImage, readText, writeText } from "@tauri-apps/plugin-clipboard-manager";
import type { AgentAccessInfo } from "./agent";
import type { DiscoveredPhone } from "./discovery";
import type { PairingCodeStatus, PairingEvent } from "./pairing";
import { encodePngRgba } from "./png";
import { normalizeSyncSettings, type PhoneNotification, type SyncSettings } from "./sync";
import { buildWlanProfileXml } from "./connect";
import {
  normalizeTunProbe,
  parseWindowsTunProbe,
  normalizeUserProxy,
  type TunProbe,
  type UserProxyConfig,
} from "./proxy";
import type { CommandResult, ToolStatus } from "./types";
import {
  COMPANION_APK_FILE_NAME,
  type CompanionApkInfo,
} from "./companion-download";

/** 平台标记：界面据此分热点等平台差异（网页版只引导手动连热点）。 */
export const PLATFORM: "windows" | "web" = "windows";

export const isTauri = (): boolean =>
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export async function toolStatus(
  adbConfigured: string,
  scrcpyConfigured: string,
): Promise<ToolStatus> {
  if (!isTauri()) {
    return {
      adb: "C:\\Program Files\\TwinLink\\tools\\adb.exe",
      scrcpy: "C:\\Program Files\\TwinLink\\tools\\scrcpy.exe",
      adbSource: "bundled",
      scrcpySource: "bundled",
    };
  }
  return invoke<ToolStatus>("tool_status", { adbConfigured, scrcpyConfigured });
}

/** 跑一条外部命令（后端做程序白名单校验与超时kill）。 */
export async function runCommand(
  program: string,
  args: string[],
  timeoutMs = 30_000,
): Promise<CommandResult> {
  if (!isTauri()) return mockRun(args);
  return invoke<CommandResult>("run_command", { program, args, timeoutMs });
}

/** 浏览器预览 mock：投屏状态按 serial 记，控制条/多开界面可完整预览。 */
const mockMirroring = new Set<string>();

export async function startScrcpy(
  program: string,
  args: string[],
  adbPath: string | null,
  serial?: string,
): Promise<void> {
  if (!isTauri()) {
    if (serial) mockMirroring.add(serial);
    return;
  }
  await invoke("start_scrcpy", { program, args, adbPath, serial: serial ?? null });
}

/** 优雅停止 scrcpy；带 serial 只停那台（多设备独立投屏），不带停全部。 */
export async function stopScrcpy(serial?: string): Promise<void> {
  if (!isTauri()) {
    if (serial) mockMirroring.delete(serial);
    else mockMirroring.clear();
    return;
  }
  await invoke("stop_scrcpy", { serial: serial ?? null });
}

export async function scrcpyRunning(serial?: string): Promise<boolean> {
  if (!isTauri()) return serial ? mockMirroring.has(serial) : mockMirroring.size > 0;
  return invoke<boolean>("scrcpy_running", { serial: serial ?? null });
}

/** 正在投屏的 serial 列表（多设备状态同步）。 */
export async function scrcpyRunningSerials(): Promise<string[]> {
  if (!isTauri()) return [...mockMirroring];
  return invoke<string[]>("scrcpy_running_serials");
}

export async function revealInExplorer(path: string): Promise<void> {
  if (!isTauri()) return;
  await invoke("reveal_in_explorer", { path });
}

export async function prepareDir(path: string): Promise<void> {
  if (!isTauri()) return;
  await invoke("prepare_dir", { path });
}

/** 注册表写完代理后通知 WinInet 刷新（后端实现，非 Windows 为空操作）。 */
export async function refreshProxySettings(): Promise<void> {
  if (!isTauri()) return;
  await invoke("refresh_proxy_settings");
}

export async function knownDirs(): Promise<{
  desktop: string;
  downloads: string;
  cache: string;
}> {
  if (!isTauri()) {
    return { desktop: "C:\\Users\\you\\Desktop", downloads: "C:\\Users\\you\\Downloads", cache: "C:\\cache" };
  }
  const [desktop, downloads, cache] = await Promise.all([
    desktopDir(),
    downloadDir(),
    appCacheDir(),
  ]);
  return { desktop, downloads, cache };
}

export const joinPath = async (...parts: string[]): Promise<string> =>
  isTauri() ? join(...parts) : parts.join("\\");

export const fileSrc = (path: string): string => (isTauri() ? convertFileSrc(path) : "");

export async function copyText(text: string): Promise<void> {
  if (isTauri()) {
    await writeText(text);
  } else {
    await navigator.clipboard.writeText(text);
  }
}

/** 选文件（多选，任意类型）；取消返回空数组。 */
export async function pickFiles(extensions?: string[]): Promise<string[]> {
  if (!isTauri()) return [];
  const result = await openDialog({
    multiple: true,
    ...(extensions
      ? { filters: [{ name: "文件", extensions }] }
      : {}),
  });
  if (!result) return [];
  return Array.isArray(result) ? result : [result];
}

/** 发图片入口：只选图片（多选），与网页版 accept=image/* 对齐。 */
export const IMAGE_EXTENSIONS = [
  "jpg", "jpeg", "png", "gif", "webp", "bmp", "heic", "heif", "avif", "svg",
];

export async function pickImages(): Promise<string[]> {
  if (!isTauri()) return [];
  const result = await openDialog({
    multiple: true,
    filters: [{ name: "图片", extensions: IMAGE_EXTENSIONS }],
  });
  if (!result) return [];
  return Array.isArray(result) ? result : [result];
}


/* ---------------- 伴侣通道：自动发现 / connect-request / 设置同步 ----------------
 * Rust 后端 companion 模块：mDNS 组播浏览、connect-request 客户端、
 * 桌面 /v1 监听（49321，手机回连设置/剪贴板/通知）。浏览器预览走 mock。 */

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

/** mDNS 浏览 _twinlink._tcp（Rust 自实现组播查询）；发现不到带 note，可手动输入 IP。 */
export async function discoverPhones(): Promise<{ phones: DiscoveredPhone[]; note: string }> {
  if (!isTauri()) {
    return {
      phones: [{ name: "Demo Phone", host: "192.168.1.10", port: 49322 }],
      note: "浏览器预览 mock 数据",
    };
  }
  return invoke<{ phones: DiscoveredPhone[]; note: string }>("discover_phones");
}

/** 向手机发 connect-request，等手机确认（Rust 等最长 65 秒）。返回原始 status/body 供纯逻辑解析。 */
export async function connectRequestPhone(
  host: string,
  port: number,
  desktopName: string,
): Promise<{ status: number; body: unknown }> {
  if (!isTauri()) {
    return { status: 200, body: { token: "demo-token", phoneName: "Demo Phone", phonePort: 49322 } };
  }
  return invoke<{ status: number; body: unknown }>("connect_request", { host, port, desktopName });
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
 * 登记已配对设备，手机回连桌面 /v1/* 时 Rust 据此校验并落盘。
 * 默认合并（启动登记不清除恢复的记录）；authoritative=true
 * 以该列表为准撤销（解除配对后用）。
 */
export async function registerCompanionTokens(
  devices: CompanionDeviceRegistration[],
  authoritative = false,
): Promise<void> {
  if (!isTauri()) return;
  await invoke("companion_set_tokens", { devices, authoritative });
}

/** 服务端已配对记录回读（重启恢复/前端本地记录丢失时合并回列表）。 */
export async function fetchCompanionDevices(): Promise<CompanionDeviceRegistration[]> {
  if (!isTauri()) return [];
  const raw = await invoke<Array<Record<string, unknown>>>("companion_devices");
  return (raw ?? [])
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
  if (!isTauri()) {
    return {
      active: true, reason: "active", code: "123456",
      expiresAt: Date.now() + 5 * 60 * 1000, remainingMs: 5 * 60 * 1000,
      attemptsLeft: 5, refreshed: false,
      name: "TwinLink 电脑", host: "192.168.1.5", port: 49321,
    };
  }
  return invoke<PairingCodeStatus>("companion_pairing_status");
}

/** 桌面改设置后更新 Rust 副本（手机 GET /v1/settings 读到的就是它）。 */
export async function setLocalSyncSettings(settings: SyncSettings): Promise<void> {
  if (!isTauri()) return;
  await invoke("companion_set_settings", { settings: JSON.stringify(settings) });
}

/** 把设置推送到手机 POST /v1/settings（需 token）。 */
export async function pushSyncSettings(phone: CompanionPhone, settings: SyncSettings): Promise<SyncSettings> {
  if (!isTauri()) return settings;
  const raw = await invoke<string>("companion_push_settings", {
    host: phone.host,
    port: phone.port,
    token: phone.token,
    settings: JSON.stringify(settings),
  });
  return normalizeSyncSettings(JSON.parse(raw) as unknown);
}

export async function fetchSyncSettings(phone: CompanionPhone): Promise<SyncSettings> {
  if (!isTauri()) return normalizeSyncSettings(null);
  const raw = await invoke<string>("companion_fetch_settings", {
    host: phone.host,
    port: phone.port,
    token: phone.token,
  });
  return normalizeSyncSettings(JSON.parse(raw) as unknown);
}

/** 桌面剪贴板文本发手机 POST /v1/clipboard（方向开关由调用方把关）。 */
export async function sendClipboardToPhone(phone: CompanionPhone, text: string): Promise<void> {
  if (!isTauri()) return;
  await invoke("companion_push_clipboard", {
    host: phone.host,
    port: phone.port,
    token: phone.token,
    text,
  });
}

/** 找手机响铃：POST 手机 /v1/ring（闹钟通道真播放，静音也出声）。 */
export async function ringPhone(
  phone: CompanionPhone,
  action: "start" | "stop",
  seconds = 30,
): Promise<void> {
  if (!isTauri()) throw new Error("当前环境无法让手机响铃");
  await invoke<string>("companion_ring", {
    host: phone.host,
    port: phone.port,
    token: phone.token,
    action,
    seconds,
  });
}

/** 取走手机推来的通知/剪贴板/设置变更（drain）。 */
export async function pollCompanionEvents(): Promise<CompanionEvents> {
  if (!isTauri()) return { notifications: [], clipboard: [], settings: null, pairings: [] };
  const raw = await invoke<{
    notifications: PhoneNotification[];
    clipboard: string[];
    settings: string | null;
    pairings: PairingEvent[];
  }>("companion_poll_events");
  return {
    notifications: raw.notifications ?? [],
    clipboard: raw.clipboard ?? [],
    settings: raw.settings ? normalizeSyncSettings(JSON.parse(raw.settings) as unknown) : null,
    pairings: raw.pairings ?? [],
  };
}

/** 生成/刷新配对码（6 位/5 分钟/一次性），前端拼二维码 JSON 展示供手机扫。 */
export async function getPairingCode(desktopName: string): Promise<PairingCodeInfo> {
  if (!isTauri()) {
    return {
      code: "123456",
      expiresAt: Date.now() + 5 * 60 * 1000,
      name: desktopName,
      host: "192.168.1.5",
      port: 49321,
    };
  }
  return invoke<PairingCodeInfo>("companion_pairing_code", { desktopName });
}

/* ---------------- 手机 App 随包 APK：一键推送安装 / 下载入口 ----------------
 * APK 随安装包带（resources/companion/），Rust 解析资源路径并跑
 * adb install -r；前端只给 serial 与已解析的 adb 路径。浏览器预览 mock。 */

/** 随包 APK 是否在、路径与大小（连接页卡片展示 + 主按钮可用性）。 */
export async function companionApkInfo(): Promise<CompanionApkInfo> {
  if (!isTauri()) {
    return {
      available: true,
      path: `C:\\Program Files\\TwinLink\\companion\\${COMPANION_APK_FILE_NAME}`,
      size: 1_300_000,
      fileName: COMPANION_APK_FILE_NAME,
    };
  }
  return invoke<CompanionApkInfo>("companion_apk_info");
}

/** 投屏通道已通时一键推送：后端 adb -s <serial> install -r 随包 APK。 */
export async function installCompanionApk(
  serial: string,
  adbPath: string,
): Promise<CommandResult> {
  if (!isTauri()) return { code: 0, stdout: "Performing Streamed Install\nSuccess\n", stderr: "" };
  return invoke<CommandResult>("companion_install_apk", { serial, adbPath });
}

/** 下载入口（Windows）：在资源管理器里定位随包 APK，可拷走手动装。 */
export async function downloadCompanionApk(): Promise<void> {
  if (!isTauri()) return;
  const info = await companionApkInfo();
  if (!info.available || !info.path) throw new Error("随包 APK 没找到，安装包不完整");
  await revealInExplorer(info.path);
}

/* ---------------- 剪贴板读取（粘贴二维码/双向同步） ---------------- */

/** 读剪贴板文本（Tauri 插件）；失败返回 null。 */
export async function readClipboardText(): Promise<string | null> {
  try {
    return isTauri() ? await readText() : await navigator.clipboard.readText();
  } catch {
    return null;
  }
}

/**
 * 读剪贴板图片为 File：Tauri 插件给 RGBA 像素，这里编码成 PNG；
 * Ctrl+V 粘贴事件（WebView2 clipboardData 带 File）是另一条路，见 app.ts。
 */
export async function readClipboardImage(): Promise<File | null> {
  if (!isTauri()) {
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
      /* 无权限 */
    }
    return null;
  }
  try {
    const image = await readImage();
    const [rgba, size] = await Promise.all([image.rgba(), image.size()]);
    const png = encodePngRgba(rgba, size.width, size.height);
    return new File([png.buffer as ArrayBuffer], "粘贴图片.png", { type: "image/png" });
  } catch {
    return null;
  }
}

/**
 * 把内存文件落到电脑临时位置，返回路径（Rust 写 app cache/incoming）。
 * 空文件（0 字节）直接拒绝、不落盘（第五批传图完整性）。
 */
export async function saveIncomingFile(file: File): Promise<string> {
  if (file.size <= 0) throw new Error(`「${file.name}」是空文件（0 字节），没有发送`);
  if (!isTauri()) return file.name;
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.byteLength <= 0) throw new Error(`「${file.name}」是空文件（0 字节），没有发送`);
  return invoke<string>("write_temp_file", { name: file.name, data: Array.from(bytes) });
}

/** 本机文件字节数（传图对账用）；拿不到（预览/文件不在）返回 null，不拦发送。 */
export async function localFileSize(path: string): Promise<number | null> {
  if (!isTauri()) return null;
  try {
    const size = await invoke<number | null>("local_file_size", { path });
    return typeof size === "number" && Number.isFinite(size) && size >= 0 ? size : null;
  } catch {
    return null;
  }
}

/* ---------------- Agent 接入（协议服务管理，Tauri 命令） ---------------- */

/** Agent 接入信息：API 地址/token/独立服务状态/skill 路径。 */
export async function agentInfo(): Promise<AgentAccessInfo> {
  if (!isTauri()) {
    return {
      address: "http://127.0.0.1:49323/agent/v1",
      token: "demo-token",
      standaloneRunning: false,
      agentDir: null,
      skillPath: null,
    };
  }
  return invoke<AgentAccessInfo>("agent_info");
}

export async function agentResetToken(): Promise<{ ok: boolean; token?: string; error?: string }> {
  if (!isTauri()) return { ok: true, token: "demo-token-reset" };
  return invoke("agent_reset_token");
}

export async function agentStart(): Promise<{ ok: boolean; running: boolean; error?: string }> {
  if (!isTauri()) return { ok: false, running: false, error: "浏览器预览不能启动服务" };
  return invoke("agent_start");
}

export async function agentStop(): Promise<{ ok: boolean; running: boolean; error?: string }> {
  if (!isTauri()) return { ok: true, running: false };
  return invoke("agent_stop");
}


/* ---------------- 用户代理配置 / 热点直连（Rust 后端） ----------------
 * 代理密码存 Windows 凭据管理器，明文不回前端（只回 hasPassword）；
 * 热点经 netsh 写 WLAN 配置文件并连接，系统可能弹确认。 */

export interface UserProxySave extends Omit<UserProxyConfig, "hasPassword"> {
  /** undefined=不改已存密码，""=清除，字符串=设置新密码 */
  password?: string;
}

export interface UserProxyTestResult { ok: boolean; ms?: number; error?: string }
export interface HotspotResult { ok: boolean; message?: string; error?: string }

let mockUserProxy: UserProxyConfig | null = null;

export async function userProxyGet(): Promise<UserProxyConfig> {
  if (!isTauri()) return normalizeUserProxy(mockUserProxy);
  return normalizeUserProxy(await invoke<unknown>("user_proxy_get"));
}

export async function userProxySave(cfg: UserProxySave): Promise<UserProxyConfig> {
  if (!isTauri()) {
    mockUserProxy = normalizeUserProxy({
      ...cfg,
      hasPassword: cfg.password === undefined ? (mockUserProxy?.hasPassword ?? false) : cfg.password !== "",
    });
    return mockUserProxy;
  }
  return normalizeUserProxy(await invoke<unknown>("user_proxy_save", { config: cfg }));
}

export async function userProxyTest(cfg: UserProxySave): Promise<UserProxyTestResult> {
  if (!isTauri()) return { ok: false, error: "浏览器预览不能测代理，在 TwinLink 里点测试" };
  return invoke<UserProxyTestResult>("user_proxy_test", { config: cfg });
}

export async function userProxyApplySystem(): Promise<{ ok: boolean; error?: string }> {
  if (!isTauri()) return { ok: false, error: "浏览器预览不能改系统代理" };
  return invoke<{ ok: boolean; error?: string }>("user_proxy_apply_system");
}

/** 加入手机热点（netsh）；连上后调用方自动扫描手机。 */
export async function joinHotspot(ssid: string, password: string): Promise<HotspotResult> {
  if (!isTauri()) return { ok: false, error: "浏览器预览不能加入热点，在 TwinLink 里操作" };
  return invoke<HotspotResult>("join_hotspot", {
    ssid: ssid.trim(),
    profileXml: buildWlanProfileXml({ ssid, password }),
  });
}

/* ---------------- 浏览器预览 mock ---------------- */

function mockRun(args: string[]): CommandResult {
  const joined = args.join(" ");
  if (joined.startsWith("devices")) {
    return {
      code: 0,
      stdout:
        "List of devices attached\n192.168.1.10:37123\tdevice product:demo model:Demo_Phone device:demo transport_id:1\n192.168.1.11:37124\tdevice product:demo model:Demo_Phone_2 device:demo transport_id:2\n",
      stderr: "",
    };
  }
  if (joined.includes("dumpsys battery")) {
    return { code: 0, stdout: "  level: 86\n  status: 2\n", stderr: "" };
  }
  if (joined.includes("df -k")) {
    return {
      code: 0,
      stdout: "Filesystem 1K-blocks Used Available Use% Mounted on\n/dev/fuse 120000000 45000000 75000000 38% /sdcard\n",
      stderr: "",
    };
  }
  if (joined.startsWith("query")) {
    return {
      code: 0,
      stdout:
        "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\n    ProxyEnable    REG_DWORD    0x1\n    ProxyServer    REG_SZ    127.0.0.1:7897\n    ProxyOverride    REG_SZ    localhost;127.*;<local>\n",
      stderr: "",
    };
  }
  return { code: 0, stdout: "", stderr: "" };
}

/**
 * TUN 探针（只读）：Rust 侧固定跑 route print -4 + ipconfig（不接受
 * 前端传命令），原文回前端用纯函数解析，区分 TUN 挡路 vs 防火墙挡路。
 * 非 Tauri（浏览器 mock）或失败返回 { probe: null }，诊断如实说信号不足。
 */
export async function tunProbe(): Promise<{
  probe: TunProbe | null;
  platform: string;
}> {
  if (!isTauri()) return { probe: null, platform: "win32" };
  try {
    const data = await invoke<{ routePrint?: unknown; ipconfig?: unknown }>(
      "tun_probe",
    );
    const routePrint = typeof data.routePrint === "string" ? data.routePrint : "";
    const ipconfig = typeof data.ipconfig === "string" ? data.ipconfig : "";
    if (!routePrint || !ipconfig) return { probe: null, platform: "win32" };
    return {
      probe: normalizeTunProbe(parseWindowsTunProbe(routePrint, ipconfig)),
      platform: "win32",
    };
  } catch {
    return { probe: null, platform: "win32" };
  }
}

/* ---------------- 一体投屏窗口（Tauri 多窗口，每台一扇） ----------------
 * 自建模式真嵌入：画面+控制在同一扇窗（label 按 serial 区分，多开
 * 各自一扇）；原生模式不开本窗。用户关窗即停该台投屏（画面就在窗里，
 * 不再有「关控制窗投屏继续」）；位置按设备记住。 */
import {
  encodeMirrorWindowState,
  MIRROR_WINDOW_HEIGHT,
  MIRROR_WINDOW_WIDTH,
  parseBarPosition,
  serializeBarPosition,
  type MirrorWindowAction,
  type MirrorWindowCommand,
  type MirrorWindowState,
} from "./controls";
import { parseEmbedMessage, type EmbedMessage } from "./mirror-embed";

type MirrorWebviewWindow = InstanceType<
  typeof import("@tauri-apps/api/webviewWindow").WebviewWindow
>;

/** 窗口 label：serial 含冒号/点不能直接用，哈希成稳定短名。 */
export function mirrorWindowLabel(serial: string): string {
  let hash = 5381;
  for (let i = 0; i < serial.length; i++) {
    hash = ((hash << 5) + hash + serial.charCodeAt(i)) >>> 0;
  }
  return `mirror-${hash.toString(16)}`;
}

const mirrorWins = new Map<string, MirrorWebviewWindow>();
const mirrorWinOpening = new Map<string, Promise<boolean>>();
const mirrorWinDismissed = new Set<string>();
const mirrorWinSuppressDismiss = new Set<string>();
let mirrorWinClosedCb: ((serial: string) => void) | null = null;

const mirrorWindowPosKey = (serial: string): string =>
  `twinlink.mirrorWindowPos.v1.${serial}`;

export function onMirrorWindowClosed(cb: (serial: string) => void): void {
  mirrorWinClosedCb = cb;
}

export const isMirrorWindowOpen = (serial: string): boolean => mirrorWins.has(serial);

/** 打开/确保某台的一体窗在显示；返回 false 表示开窗失败（主窗口报错回退）。 */
export async function openMirrorWindow(
  state: MirrorWindowState,
  opts: { reopen?: boolean } = {},
): Promise<boolean> {
  if (!isTauri()) return false;
  const serial = state.serial;
  if (opts.reopen) mirrorWinDismissed.delete(serial);
  if (mirrorWinDismissed.has(serial)) return false;
  if (mirrorWins.has(serial)) {
    updateMirrorWindow(state);
    return true;
  }
  const opening = mirrorWinOpening.get(serial);
  if (opening) return opening;
  const task = (async (): Promise<boolean> => {
    try {
      const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
      const label = mirrorWindowLabel(serial);
      const existing = await WebviewWindow.getByLabel(label);
      if (existing) {
        mirrorWins.set(serial, existing);
        updateMirrorWindow(state);
        return true;
      }
      let pos: { x: number; y: number } | null = null;
      try {
        pos = parseBarPosition(localStorage.getItem(mirrorWindowPosKey(serial)));
      } catch {
        pos = null;
      }
      const win = new WebviewWindow(label, {
        url: `index.html?mirror=1&state=${encodeMirrorWindowState(state)}`,
        title: `TwinLink 投屏 · ${state.name}`,
        width: MIRROR_WINDOW_WIDTH,
        height: MIRROR_WINDOW_HEIGHT,
        minWidth: 300,
        minHeight: 480,
        decorations: false,
        resizable: true,
        ...(pos ? { x: pos.x, y: pos.y } : {}),
      });
      const created = await new Promise<boolean>((resolve) => {
        void win.once("tauri://created", () => resolve(true));
        void win.once("tauri://error", () => resolve(false));
        setTimeout(() => resolve(false), 5000);
      });
      if (!created) return false;
      mirrorWins.set(serial, win);
      await win.onCloseRequested(() => {
        mirrorWins.delete(serial);
        if (!mirrorWinSuppressDismiss.has(serial)) {
          mirrorWinDismissed.add(serial);
          mirrorWinClosedCb?.(serial);
        }
      });
      let moveTimer: ReturnType<typeof setTimeout> | null = null;
      await win.onMoved(({ payload }) => {
        if (moveTimer) clearTimeout(moveTimer);
        moveTimer = setTimeout(() => {
          void (async () => {
            try {
              const scale = await win.scaleFactor();
              localStorage.setItem(
                mirrorWindowPosKey(serial),
                serializeBarPosition({ x: payload.x / scale, y: payload.y / scale }),
              );
            } catch {
              /* 记不住位置不影响投屏 */
            }
          })();
        }, 300);
      });
      return true;
    } catch {
      mirrorWins.delete(serial);
      return false;
    } finally {
      mirrorWinOpening.delete(serial);
    }
  })();
  mirrorWinOpening.set(serial, task);
  return task;
}

/** 主窗口 → 某台一体窗推送最新状态。 */
export function updateMirrorWindow(state: MirrorWindowState): void {
  if (!isTauri() || !mirrorWins.has(state.serial)) return;
  void import("@tauri-apps/api/event")
    .then(({ emitTo }) =>
      emitTo(mirrorWindowLabel(state.serial), "mirror-state", state),
    )
    .catch(() => undefined);
}

/** 主窗口 → 某台一体窗发命令（录屏/截图/停止在窗内执行）。 */
export function sendMirrorCommand(serial: string, command: MirrorWindowCommand): void {
  if (!isTauri()) return;
  void import("@tauri-apps/api/event")
    .then(({ emitTo }) => emitTo(mirrorWindowLabel(serial), "mirror-command", command))
    .catch(() => undefined);
}

/** 把某台一体窗带到前台（多开 chips 切换）。 */
export async function focusMirrorWindow(serial: string): Promise<void> {
  const win = mirrorWins.get(serial);
  if (!win) return;
  try {
    await win.setFocus();
  } catch {
    /* 窗已不在就算了 */
  }
}

/**
 * 主窗口关一体窗：带 serial 只关那台，不带关全部（切原生/停全部）。
 * 清掉「用户已关」记忆，下次投屏照常开窗。
 */
export async function closeMirrorWindow(serial?: string): Promise<void> {
  const serials = serial ? [serial] : [...mirrorWins.keys()];
  for (const s of serials) {
    mirrorWinDismissed.delete(s);
    const win = mirrorWins.get(s);
    mirrorWins.delete(s);
    if (!win || !isTauri()) continue;
    mirrorWinSuppressDismiss.add(s);
    try {
      await win.close();
    } catch {
      /* 窗已不在就算关好 */
    } finally {
      setTimeout(() => mirrorWinSuppressDismiss.delete(s), 500);
    }
  }
}

/** 关掉不在保留名单里的一体窗（投屏已停的台）。 */
export async function closeMirrorWindowsExcept(keepSerials: readonly string[]): Promise<void> {
  const keep = new Set(keepSerials);
  for (const serial of [...mirrorWins.keys()]) {
    if (!keep.has(serial)) await closeMirrorWindow(serial);
  }
}

/** 主窗口接收一体窗动作（结果回报/停投屏/切设备/就绪）。 */
export function onMirrorAction(cb: (action: MirrorWindowAction) => void): void {
  if (!isTauri()) return;
  void import("@tauri-apps/api/event")
    .then(({ listen }) =>
      listen<MirrorWindowAction>("mirror-action", (event) => cb(event.payload)),
    )
    .catch(() => undefined);
}

/** 一体窗 → 主窗口发动作。 */
export function sendMirrorAction(action: MirrorWindowAction): void {
  if (!isTauri()) return;
  void import("@tauri-apps/api/event")
    .then(({ emitTo }) => emitTo("main", "mirror-action", action))
    .catch(() => undefined);
}

/** 一体窗接收主窗口状态推送。 */
export function onMirrorState(cb: (state: MirrorWindowState) => void): void {
  if (!isTauri()) return;
  void import("@tauri-apps/api/event")
    .then(({ listen }) =>
      listen<MirrorWindowState>("mirror-state", (event) => cb(event.payload)),
    )
    .catch(() => undefined);
}

/** 一体窗接收主窗口命令。 */
export function onMirrorCommand(cb: (command: MirrorWindowCommand) => void): void {
  if (!isTauri()) return;
  void import("@tauri-apps/api/event")
    .then(({ listen }) =>
      listen<MirrorWindowCommand>("mirror-command", (event) => cb(event.payload)),
    )
    .catch(() => undefined);
}

/** 一体窗全屏切换（作用于一体窗本身，画面随窗放大）。 */
export async function toggleMirrorFullscreen(): Promise<void> {
  if (!isTauri()) {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
    return;
  }
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  const win = getCurrentWindow();
  await win.setFullscreen(!(await win.isFullscreen()));
}

/** 一体窗自己关自己（停投屏收尾后调用）。 */
export async function closeMirrorWindowSelf(): Promise<void> {
  if (!isTauri()) {
    window.close();
    return;
  }
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  await getCurrentWindow().close();
}

/* ---------------- 真嵌入会话（Rust mirror_embed） ----------------
 * 一体窗前端调用：启动会话后帧消息经 Channel 二进制到达，
 * 控制注入走小命令。浏览器预览无后端，启动直接报错说明。 */

export interface EmbedStartParams {
  serial: string;
  adbPath: string;
  scrcpyPath: string;
  maxSize: number;
  bitRate: number;
  maxFps: number;
  stayAwake: boolean;
  clipboardAutosync: boolean;
  screenOff: boolean;
}

/** 启动嵌入会话；onMessage 收到 session/config/media/resync/ended 等帧消息。 */
export async function startEmbeddedMirror(
  params: EmbedStartParams,
  onMessage: (message: EmbedMessage) => void,
): Promise<void> {
  if (!isTauri()) throw new Error("浏览器预览不能投屏，在 TwinLink 里打开一体窗");
  const { Channel } = await import("@tauri-apps/api/core");
  const channel = new Channel<ArrayBuffer>();
  channel.onmessage = (data) => {
    const message = parseEmbedMessage(data);
    if (message) onMessage(message);
  };
  await invoke("mirror_embed_start", { args: params, onFrame: channel });
}

export async function stopEmbeddedMirror(serial?: string): Promise<void> {
  if (!isTauri()) return;
  await invoke("mirror_embed_stop", { serial: serial ?? null });
}

/** 正在嵌入投屏的 serial 列表（主窗口轮询同步真实状态）。 */
export async function embeddedRunningSerials(): Promise<string[]> {
  if (!isTauri()) return [];
  return invoke<string[]>("mirror_embed_running_serials");
}

export async function embedKey(serial: string, code: number): Promise<void> {
  if (!isTauri()) return;
  await invoke("mirror_embed_key", { serial, code });
}

export async function embedTouch(
  serial: string,
  action: 0 | 1 | 2,
  x: number,
  y: number,
  width: number,
  height: number,
): Promise<void> {
  if (!isTauri()) return;
  await invoke("mirror_embed_touch", { serial, action, x, y, width, height });
}

export async function embedScroll(
  serial: string,
  x: number,
  y: number,
  width: number,
  height: number,
  dx: number,
  dy: number,
): Promise<void> {
  if (!isTauri()) return;
  await invoke("mirror_embed_scroll", { serial, x, y, width, height, dx, dy });
}

export async function embedText(serial: string, text: string): Promise<void> {
  if (!isTauri() || !text) return;
  await invoke("mirror_embed_text", { serial, text });
}

export async function embedSetClipboard(
  serial: string,
  text: string,
  paste: boolean,
): Promise<void> {
  if (!isTauri() || !text) return;
  await invoke("mirror_embed_set_clipboard", { serial, text, paste });
}

/**
 * 截图取帧/录屏分流保存到桌面：字节以原始 invoke body 传
 * （不走 JSON 数组），返回落盘完整路径。
 */
export async function saveMirrorCapture(
  kind: "screenshot" | "record",
  bytes: Uint8Array,
): Promise<string> {
  if (!isTauri()) throw new Error("浏览器预览不能保存到桌面");
  return invoke<string>("mirror_embed_save", bytes, {
    headers: { "x-twinlink-kind": kind },
  });
}
