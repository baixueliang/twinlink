/** TwinLink 双生（本地网页版，源自 Windows 版复用）共享类型。纯逻辑模块只依赖本文件，便于单测。 */

export type ConnMode = "wifi" | "qr" | "code" | "usb";

import type { PairedDevice } from "./devices";
import type { SyncSettings } from "./sync";
import { DEFAULT_SYNC_SETTINGS } from "./sync";

export type Quality = "流畅" | "均衡" | "清晰";

/** 投屏窗口形态（用户自选、记住）：custom=自建一体窗（独立窗口+无边框图标栏）；native=scrcpy 原生窗、不加控制栏。 */
export type MirrorWindowMode = "custom" | "native";

export interface MirrorSettings {
  quality: Quality;
  /** 投屏时熄灭手机屏幕 */
  screenOff: boolean;
  /** 投屏时保持手机常亮 */
  stayAwake: boolean;
  /** 电脑与手机剪贴板自动同步 */
  clipboardSync: boolean;
  /** 投屏窗口形态：自建一体窗 / 原生窗口（选择记住） */
  windowMode: MirrorWindowMode;
}

export interface DeviceInfo {
  /** 优先通道 serial（IP:port > USB > mDNS 名），日常 adb/scrcpy 操作用它 */
  serial: string;
  /** 同一台手机的全部 adb 通道 serial（mDNS + IP:port 合并后，优先的在前）；单通道可缺省 */
  serials?: string[];
  model: string;
  /** 连接方式文案：Wi-Fi / USB */
  connType: "Wi-Fi" | "USB";
  battery: number | null;
  storageUsedGB: number | null;
  storageTotalGB: number | null;
}

export interface PhoneFile {
  /** 文件名（相册条目为完整路径） */
  name: string;
  isDir: boolean;
  /** 修改时间 epoch 秒，未知为 null */
  mtime: number | null;
  size: number;
}

export interface PhoneApp {
  pkg: string;
  name: string;
}

/** 本地服务后端 /api/run 的返回。 */
export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** adb / scrcpy 工具路径解析结果（本地服务后端返回）。 */
export interface ToolStatus {
  adb: string | null;
  scrcpy: string | null;
  /** 每个工具的来源：bundled（随包）/ configured（用户配置）/ path（系统 PATH）/ missing */
  adbSource: ToolSource;
  scrcpySource: ToolSource;
}

export type ToolSource = "bundled" | "configured" | "path" | "missing";

export interface ProxyState {
  enabled: boolean;
  server: string;
  /** ProxyOverride 绕过列表（已拆分、去空） */
  override: string[];
  /** 后端平台（darwin/win32/linux，网页版后端回；Windows 版前端自填 win32） */
  platform?: string | undefined;
  /** TUN 探针信号（只读采集，见 lib/proxy 的 TunProbe；没查到为 null/缺失） */
  tunProbe?: import("./proxy").TunProbe | null;
}

export interface DiagItem {
  ok: boolean;
  text: string;
}

export interface AppSettings {
  mirror: MirrorSettings;
  /** 用户手动指定的工具路径，空字符串表示自动解析 */
  adbPath: string;
  scrcpyPath: string;
  lastSerial: string;
  lastModel: string;
  phoneDir: string;
  /** 四端统一同步设置（剪贴板双向/通知），与手机 /v1/settings 互推 */
  sync: SyncSettings;
  /** 已配对设备（上限 4），含伴侣 token，持久化自动重连 */
  pairedDevices: PairedDevice[];
  /** 当前选中的设备 serial（多设备切换） */
  activeSerial: string;
  /** 是否已看过首次引导（含可选的装手机 App 一步） */
  onboarded: boolean;
  /** 手机 App 下载二维码链接（统一配置项）；空 = 默认占位官网下载页 */
  companionDownloadUrl: string;
}

export const DEFAULT_SETTINGS: AppSettings = {
  mirror: { quality: "流畅", screenOff: false, stayAwake: true, clipboardSync: true, windowMode: "custom" }, // 默认流畅档（低延迟优先），已存设置不覆盖
  adbPath: "",
  scrcpyPath: "",
  lastSerial: "",
  lastModel: "",
  phoneDir: "/sdcard/Download",
  sync: structuredClone(DEFAULT_SYNC_SETTINGS),
  pairedDevices: [],
  activeSerial: "",
  onboarded: false,
  companionDownloadUrl: "",
};
