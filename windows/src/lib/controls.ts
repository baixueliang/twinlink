/**
 * 投屏一体窗口控件与键盘快捷键（纯逻辑，可单测）。
 * 投屏时一扇自建窗口式面板：标题栏（拖动/设备名/停投屏）+ 舞台区 +
 * 侧边图标工具 + 底部导航三键，无折叠，按钮严格等宽等距对齐；
 * 快捷键只在投屏中且没在输入框打字时生效，名称靠悬停提示。
 */

export interface MirrorControl {
  id:
    | "back"
    | "home"
    | "recents"
    | "volume-up"
    | "volume-down"
    | "power"
    | "screenshot"
    | "record"
    | "fullscreen"
    | "paste";
  label: string;
  /** Android keycode；截图不是 keyevent，为 null */
  code: number | null;
  /** 快捷键展示文案 */
  shortcut: string;
  /** KeyboardEvent.key 匹配值（小写比较） */
  key: string;
}

export const MIRROR_CONTROLS: MirrorControl[] = [
  { id: "back", label: "返回", code: 4, shortcut: "Esc", key: "escape" },
  { id: "home", label: "主页", code: 3, shortcut: "H", key: "h" },
  { id: "recents", label: "多任务", code: 187, shortcut: "M", key: "m" },
  { id: "volume-up", label: "音量+", code: 24, shortcut: "↑", key: "arrowup" },
  { id: "volume-down", label: "音量−", code: 25, shortcut: "↓", key: "arrowdown" },
  { id: "power", label: "电源", code: 26, shortcut: "P", key: "p" },
  { id: "screenshot", label: "截图", code: null, shortcut: "S", key: "s" },
  // 录屏/粘贴不绑单键（粘贴走 Ctrl/Cmd+V），按钮上不标快捷键
  { id: "record", label: "录屏", code: null, shortcut: "", key: "" },
  { id: "fullscreen", label: "全屏", code: null, shortcut: "F", key: "f" },
  { id: "paste", label: "粘贴", code: null, shortcut: "", key: "" },
];

/**
 * 底部导航三键：只图标（语义名，渲染走 ui/icons 的 Iconoir SVG），
 * 无文字、无小三角残留。顺序与 vivo 导航一致：左多任务、中主页、右返回；
 * 名称只出现在悬停提示（title）与 aria-label。
 */
export const MIRROR_NAV_ICONS = { recents: "recents", home: "home", back: "back" } as const;
export const NAV_CONTROL_IDS = ["recents", "home", "back"] as const;

/**
 * 侧边栏只图标：音量/电源/截图/录屏/全屏/粘贴/停投屏全是语义名
 * （渲染走 ui/icons 的 Iconoir SVG，缺失的 power 为 Lucide 补），
 * 名称靠悬停提示（title）与 aria-label，不占文字宽。
 */
export const MIRROR_SIDE_ICONS = {
  "volume-down": "volume-1",
  "volume-up": "volume-2",
  power: "power",
  screenshot: "screenshot",
  record: "circle",
  fullscreen: "expand",
  paste: "paste",
} as const;
export const MIRROR_STOP_ICON = "square" as const;
/** 侧边栏控件：音量/电源/截图/录屏/全屏/粘贴。 */
export const SIDE_CONTROL_IDS = [
  "volume-up",
  "volume-down",
  "power",
  "screenshot",
  "record",
  "fullscreen",
  "paste",
] as const;

/**
 * 一体窗口作用于哪台：用户在窗上选过的台还在投屏就用它，
 * 否则用当前设备（在投屏时），再否则第一台投屏中的；没投屏返回 null。
 */
export function pickBarTarget(
  mirroringSerials: readonly string[],
  currentSerial: string | null,
  chosenSerial: string,
): string | null {
  if (chosenSerial && mirroringSerials.includes(chosenSerial)) return chosenSerial;
  if (currentSerial && mirroringSerials.includes(currentSerial)) return currentSerial;
  return mirroringSerials[0] ?? null;
}

/**
 * 按键 → 控制动作。带 Ctrl/Cmd/Alt 的组合键不抢（留给粘贴等系统快捷键），
 * 在输入框/文本域/可编辑区打字时不触发。
 */
export function controlForKey(
  event: { key: string; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean },
  targetIsEditable: boolean,
): MirrorControl | null {
  if (targetIsEditable) return null;
  if (event.ctrlKey || event.metaKey || event.altKey) return null;
  const key = event.key.toLowerCase();
  return MIRROR_CONTROLS.find((c) => c.key !== "" && c.key === key) ?? null;
}

export function isEditableTarget(target: unknown): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as { tagName?: string; isContentEditable?: boolean };
  return (
    el.isContentEditable === true ||
    el.tagName === "INPUT" ||
    el.tagName === "TEXTAREA" ||
    el.tagName === "SELECT"
  );
}

/* ---------------- 投屏一体窗口可拖动定位（按设备记住位置） ---------------- */

/** 一体窗口左上角坐标（px，相对视口）。 */
export interface BarPosition { x: number; y: number }

export const mirrorBarStorageKey = (serial: string): string =>
  `twinlink.mirrorBarPos.v1.${serial}`;

/** 解析持久化位置：坏数据/缺失返回 null（回默认位）。 */
export function parseBarPosition(raw: string | null): BarPosition | null {
  if (!raw) return null;
  try {
    const data = JSON.parse(raw) as Partial<BarPosition>;
    if (typeof data.x !== "number" || typeof data.y !== "number") return null;
    if (!Number.isFinite(data.x) || !Number.isFinite(data.y)) return null;
    return { x: data.x, y: data.y };
  } catch {
    return null;
  }
}

export const serializeBarPosition = (pos: BarPosition): string =>
  JSON.stringify({ x: Math.round(pos.x), y: Math.round(pos.y) });

/** 把位置钳进视口（留 margin），窗口变小/换设备也不会拖丢。 */
export function clampBarPosition(
  pos: BarPosition,
  viewport: { width: number; height: number },
  bar: { width: number; height: number },
  margin = 8,
): BarPosition {
  const maxX = Math.max(margin, viewport.width - bar.width - margin);
  const maxY = Math.max(margin, viewport.height - bar.height - margin);
  return {
    x: Math.min(Math.max(pos.x, margin), maxX),
    y: Math.min(Math.max(pos.y, margin), maxY),
  };
}

/** 默认位：底部居中；多开时按序号向上错开，避免几条叠在一起。 */
export function defaultBarPosition(
  viewport: { width: number; height: number },
  bar: { width: number; height: number },
  index = 0,
): BarPosition {
  return clampBarPosition(
    {
      x: (viewport.width - bar.width) / 2,
      y: viewport.height - bar.height - 18 - index * (bar.height + 10),
    },
    viewport,
    bar,
  );
}

/** 拖动：起点位置 + 指针位移，再钳进视口。 */
export function dragBarPosition(
  start: BarPosition,
  dx: number,
  dy: number,
  viewport: { width: number; height: number },
  bar: { width: number; height: number },
): BarPosition {
  return clampBarPosition({ x: start.x + dx, y: start.y + dy }, viewport, bar);
}

/* ---------------- 投屏独立窗口（第七批：自建一体窗 / 原生窗自选） ---------------- */

/** 自建一体窗规格（四端同规格）：右侧图标栏 36 宽、图标直接无边框、整格热区。 */
export const MIRROR_RAIL_WIDTH = 36;
/** 一体窗默认尺寸：画面区约 344 宽（手机竖屏比例）+ 右侧 36 图标栏。 */
export const MIRROR_WINDOW_WIDTH = 380;
export const MIRROR_WINDOW_HEIGHT = 720;

/** 独立投屏窗口要展示的状态（主窗口 → 投屏窗口）。 */
export interface MirrorWindowState {
  serial: string;
  name: string;
  quality: string;
  recording: boolean;
  current: boolean;
  /** 全部投屏中的设备（多开时窗内等宽 chips 切换作用设备） */
  devices: { serial: string; name: string }[];
  /** 真嵌入一体窗参数：画面在本窗解码显示（自建模式） */
  embedded?: boolean;
  adbPath?: string;
  scrcpyPath?: string;
  maxSize?: number;
  bitRate?: number;
  maxFps?: number;
  stayAwake?: boolean;
  screenOff?: boolean;
  clipboardSync?: boolean;
  /** 主窗口递增此值要求一体窗按新参数重启流（改画质/设置时） */
  sessionNonce?: number;
}

/**
 * 投屏窗口 → 主窗口的动作。一体窗内能自己做的（画面/注入/截图取帧/
 * 录屏分流）都在窗内完成，只把结果回报主窗口同步状态；
 * 粘贴二维码/图片等走主窗口既有链路的仍发 control。
 */
export type MirrorWindowAction =
  | { type: "ready"; serial?: string }
  | { type: "control"; id: MirrorControl["id"]; serial: string }
  | { type: "stop"; serial: string }
  | { type: "target"; serial: string }
  | { type: "embed-started"; serial: string }
  | { type: "embed-error"; serial: string; message: string }
  | { type: "record-state"; serial: string; recording: boolean; path?: string; error?: string }
  | { type: "capture-saved"; serial: string; kind: "screenshot" | "record"; path: string }
  | { type: "notice"; serial: string; message: string; error?: boolean };

/** 主窗口 → 一体窗的命令（录屏/截图/停止都在窗内执行）。 */
export type MirrorWindowCommand =
  | { type: "record-toggle" }
  | { type: "screenshot" }
  | { type: "stop" };

/** 初始状态进 URL 参数（独立窗口打开即有内容，不等主窗口推送）。 */
export function encodeMirrorWindowState(state: MirrorWindowState): string {
  return encodeURIComponent(JSON.stringify(state));
}

export function decodeMirrorWindowState(raw: string | null): MirrorWindowState | null {
  if (!raw) return null;
  try {
    const d = JSON.parse(decodeURIComponent(raw)) as Partial<MirrorWindowState>;
    if (typeof d.serial !== "string" || !d.serial) return null;
    const state: MirrorWindowState = {
      serial: d.serial,
      name: typeof d.name === "string" && d.name ? d.name : d.serial,
      quality: typeof d.quality === "string" ? d.quality : "",
      recording: d.recording === true,
      current: d.current === true,
      devices: Array.isArray(d.devices)
        ? d.devices.filter(
            (x): x is { serial: string; name: string } =>
              Boolean(x) && typeof x.serial === "string" && typeof x.name === "string",
          )
        : [],
    };
    // 嵌入参数只在带了的时候透传（旧状态往返不增字段）
    if (typeof d.embedded === "boolean") state.embedded = d.embedded;
    if (typeof d.adbPath === "string") state.adbPath = d.adbPath;
    if (typeof d.scrcpyPath === "string") state.scrcpyPath = d.scrcpyPath;
    if (typeof d.maxSize === "number") state.maxSize = d.maxSize;
    if (typeof d.bitRate === "number") state.bitRate = d.bitRate;
    if (typeof d.maxFps === "number") state.maxFps = d.maxFps;
    if (typeof d.stayAwake === "boolean") state.stayAwake = d.stayAwake;
    if (typeof d.screenOff === "boolean") state.screenOff = d.screenOff;
    if (typeof d.clipboardSync === "boolean") state.clipboardSync = d.clipboardSync;
    if (typeof d.sessionNonce === "number") state.sessionNonce = d.sessionNonce;
    return state;
  } catch {
    return null;
  }
}

/** 是否为独立投屏窗口页面（?mirror=1）：主程序据此只渲染投屏窗、不跑整套主界面。 */
export function isMirrorWindowPage(search: string): boolean {
  return new URLSearchParams(search).get("mirror") === "1";
}
