/**
 * 四端统一同步设置协议（纯逻辑，可单测）。
 *
 * 契约：GET/POST /v1/settings（需 token），字段固定为
 * { clipboardDesktopToPhone, clipboardPhoneToDesktop, notificationSync,
 *   notificationMode: "all"|"code"|"important", importantApps: string[],
 *   verificationCodeAlways: boolean }（白名单模式下验证码是否放行，默认 true）
 * 默认全开、mode=all；任一端改动后推送对方并持久化。
 * 关时语义：不发（桌面剪贴板不外送）、不应用（手机剪贴板不写桌面）、
 * 不弹通知（notificationSync=false 或模式过滤掉时不提示）。
 */

export type NotificationMode = "all" | "code" | "important";

export interface SyncSettings {
  clipboardDesktopToPhone: boolean;
  clipboardPhoneToDesktop: boolean;
  notificationSync: boolean;
  notificationMode: NotificationMode;
  /** important 模式下放行的应用（包名或应用名，大小写不敏感包含匹配） */
  importantApps: string[];
  /** important（白名单）模式下验证码通知是否始终放行，默认 true */
  verificationCodeAlways: boolean;
}

export const DEFAULT_SYNC_SETTINGS: SyncSettings = {
  clipboardDesktopToPhone: true,
  clipboardPhoneToDesktop: true,
  notificationSync: true,
  notificationMode: "all",
  importantApps: [],
  verificationCodeAlways: true,
};

export const NOTIFICATION_MODES: { value: NotificationMode; label: string }[] = [
  { value: "all", label: "全部通知" },
  { value: "code", label: "仅验证码" },
  { value: "important", label: "仅重要应用" },
];

const MODES: NotificationMode[] = ["all", "code", "important"];

/** 防御式解析任意来源（本地存储 / 手机推送）的设置：坏字段回退默认，绝不抛错。 */
export function normalizeSyncSettings(raw: unknown): SyncSettings {
  if (!raw || typeof raw !== "object") return structuredClone(DEFAULT_SYNC_SETTINGS);
  const d = raw as Record<string, unknown>;
  const apps = Array.isArray(d.importantApps)
    ? [...new Set(d.importantApps.map((a) => String(a).trim()).filter(Boolean))].slice(0, 50)
    : [];
  return {
    clipboardDesktopToPhone: d.clipboardDesktopToPhone !== false,
    clipboardPhoneToDesktop: d.clipboardPhoneToDesktop !== false,
    notificationSync: d.notificationSync !== false,
    notificationMode: MODES.includes(d.notificationMode as NotificationMode)
      ? (d.notificationMode as NotificationMode)
      : "all",
    importantApps: apps,
    verificationCodeAlways: d.verificationCodeAlways !== false,
  };
}

export function syncSettingsEqual(a: SyncSettings, b: SyncSettings): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** 旧版单开关 clipboardSync 迁移：关 = 双向都关；开 = 双向都开。 */
export function syncFromLegacyClipboard(clipboardSync: boolean): SyncSettings {
  return {
    ...structuredClone(DEFAULT_SYNC_SETTINGS),
    clipboardDesktopToPhone: clipboardSync,
    clipboardPhoneToDesktop: clipboardSync,
  };
}

/**
 * scrcpy 的 --no-clipboard-autosync 是双向总闸，没有单向选项：
 * 双向都开才启用 autosync；任一方向关就关 autosync，
 * 开着的那个方向改走伴侣通道（/v1/clipboard）单向同步。
 */
export const scrcpyClipboardAutosync = (s: SyncSettings): boolean =>
  s.clipboardDesktopToPhone && s.clipboardPhoneToDesktop;

export interface PhoneNotification {
  app: string;
  title: string;
  text: string;
  /** 手机端若已提取验证码可直接带上；没有则桌面端从文本提取 */
  code?: string;
  at?: number;
}

export function normalizeNotification(raw: unknown): PhoneNotification | null {
  if (!raw || typeof raw !== "object") return null;
  const d = raw as Record<string, unknown>;
  const app = typeof d.app === "string" ? d.app : "";
  const title = typeof d.title === "string" ? d.title : "";
  const text = typeof d.text === "string" ? d.text : "";
  if (!app && !title && !text) return null;
  return {
    app,
    title,
    text,
    ...(typeof d.code === "string" && d.code ? { code: d.code } : {}),
    ...(typeof d.at === "number" ? { at: d.at } : {}),
  };
}

/** 从通知文本提取验证码：优先「验证码/校验码/code」附近的 4–8 位数字，其次独立 6 位数字。 */
export function extractVerificationCode(text: string): string | null {
  const near = /(?:验证码|校验码|动态码|code|otp)[^\d]{0,12}(\d{4,8})/i.exec(text);
  if (near?.[1]) return near[1];
  const before = /(\d{4,8})[^\d]{0,12}(?:验证码|校验码|动态码)/.exec(text);
  if (before?.[1]) return before[1];
  const six = /(?<!\d)(\d{6})(?!\d)/.exec(text);
  return six?.[1] ?? null;
}

export interface NotificationDecision {
  show: boolean;
  /** 提取到的验证码（show 且有码时 UI 可一键复制） */
  code: string | null;
  reason: string;
}

/** 通知是否弹提示：总开关关一律不弹；code 只弹带验证码的；important 只弹名单内应用。 */
export function decideNotification(
  n: PhoneNotification,
  s: SyncSettings,
): NotificationDecision {
  const code = n.code ?? extractVerificationCode(`${n.title} ${n.text}`);
  if (!s.notificationSync) return { show: false, code, reason: "通知同步已关" };
  if (s.notificationMode === "code") {
    return code
      ? { show: true, code, reason: "验证码通知" }
      : { show: false, code, reason: "非验证码通知（仅验证码模式）" };
  }
  if (s.notificationMode === "important") {
    if (code && s.verificationCodeAlways) {
      return { show: true, code, reason: "验证码始终放行" };
    }
    const hay = `${n.app} ${n.title}`.toLowerCase();
    const hit = s.importantApps.some((a) => a && hay.includes(a.toLowerCase()));
    return hit
      ? { show: true, code, reason: "重要应用通知" }
      : { show: false, code, reason: "不在重要应用名单" };
  }
  return { show: true, code, reason: "全部通知模式" };
}

/** importantApps 输入框文本（逗号/顿号/换行分隔）→ 名单。 */
export function parseImportantApps(text: string): string[] {
  return [...new Set(text.split(/[,，、\n]/).map((a) => a.trim()).filter(Boolean))].slice(0, 50);
}
