/**
 * adb 命令拼接与输出解析（纯函数，无副作用）。
 *
 * 约定：所有命令都以参数数组形式传给后端执行，绝不拼 shell 字符串，
 * 避免路径含空格/中文时的转义问题。唯一例外是手机端 shell 脚本
 * （stat 批量取文件信息），那是 adb shell 的单个参数，内部路径已做引用。
 */
import type { PhoneFile } from "./types";

/* ---------------- 命令拼接 ---------------- */

export const adbDevicesArgs = (): string[] => ["devices", "-l"];
export const adbMdnsArgs = (): string[] => ["mdns", "services"];
export const adbPairArgs = (address: string, code: string): string[] => [
  "pair",
  address.trim(),
  code.trim(),
];
export const adbConnectArgs = (address: string): string[] => ["connect", address.trim()];
export const adbDisconnectArgs = (address: string): string[] => [
  "disconnect",
  address.trim(),
];

export const shellArgs = (serial: string, ...cmd: string[]): string[] => [
  "-s",
  serial,
  "shell",
  ...cmd,
];

export const keyeventArgs = (serial: string, code: number): string[] =>
  shellArgs(serial, "input", "keyevent", String(code));

/** 快捷控制栏按键（Android keycode）。 */
export const QUICK_KEYS = [
  { label: "返回", code: 4 },
  { label: "主页", code: 3 },
  { label: "多任务", code: 187 },
  { label: "音量−", code: 25 },
  { label: "音量+", code: 24 },
  { label: "电源", code: 26 },
] as const;

export const launchAppArgs = (serial: string, pkg: string): string[] =>
  shellArgs(serial, "monkey", "-p", pkg, "-c", "android.intent.category.LAUNCHER", "1");

export const listPackagesArgs = (serial: string, thirdPartyOnly: boolean): string[] =>
  thirdPartyOnly
    ? shellArgs(serial, "pm", "list", "packages", "-3")
    : shellArgs(serial, "pm", "list", "packages");

// 远端必须拼完整文件名：Windows adb 对中文等非 ASCII 本机文件名推到
// 「目录/」会把 basename 弄丢、报 remote couldn't create file: Is a directory
// （2026-12-31 网页版真机实测：粘贴图片中文名必失败，拼完整路径即通）。
export const pushArgs = (serial: string, local: string, phoneDir: string): string[] => [
  "-s",
  serial,
  "push",
  local,
  `${phoneDir.replace(/\/$/, "")}/${local.split(/[\\/]/).pop() ?? local}`,
];

/**
 * 推到手机端指定完整路径（远端文件名与本机 basename 不同时用）。
 * 粘贴图片本机落盘名带时间戳前缀、手机端要用干净名，校验/删残也查这个
 * 路径——三处必须同一路径，否则对账永远查不到文件、误判没送到
 * （2026-12-31 Windows 真机实测：粘贴图片必失败）。
 */
export const pushArgsTo = (serial: string, local: string, phonePath: string): string[] => [
  "-s",
  serial,
  "push",
  local,
  phonePath,
];

export const pullArgs = (serial: string, phonePath: string, localDest: string): string[] => [
  "-s",
  serial,
  "pull",
  phonePath,
  localDest,
];

export const installArgs = (serial: string, apkPath: string): string[] => [
  "-s",
  serial,
  "install",
  "-r",
  apkPath,
];

export const batteryArgs = (serial: string): string[] =>
  shellArgs(serial, "dumpsys", "battery");

/** 查某包是否已装：装了输出 package:/data/app/.../base.apk，没装输出为空。 */
export const packagePathArgs = (serial: string, pkg: string): string[] =>
  shellArgs(serial, "pm", "path", pkg);

export const dfArgs = (serial: string): string[] => shellArgs(serial, "df", "-k", "/sdcard");

/** 单引号引用手机端 shell 路径（处理空格与单引号本身）。 */
export function shellQuote(path: string): string {
  return `'${path.replace(/'/g, `'\\''`)}'`;
}

export const joinPhonePath = (dir: string, name: string): string =>
  `${dir.replace(/\/$/, "")}/${name}`;

/**
 * 批量取目录条目信息：每行 `类型|mtime|大小|完整路径`。
 * toybox stat 支持 -c 格式；不可用时上层回退 ls。
 */
export function statScript(dir: string): string {
  return `for f in ${shellQuote(dir)}/*; do [ -e "$f" ] && stat -c '%F|%Y|%s|%n' "$f"; done`;
}

export const listDirFallbackArgs = (serial: string, dir: string): string[] =>
  shellArgs(serial, "ls", "-1", dir);

export const deleteArgs = (serial: string, phonePath: string): string[] =>
  shellArgs(serial, "rm", "-rf", shellQuote(phonePath));

export const renameArgs = (serial: string, from: string, to: string): string[] =>
  shellArgs(serial, "mv", shellQuote(from), shellQuote(to));

export const mkdirArgs = (serial: string, phonePath: string): string[] =>
  shellArgs(serial, "mkdir", "-p", shellQuote(phonePath));

/** 在手机浏览器打开链接。 */
export const openLinkArgs = (serial: string, url: string): string[] =>
  shellArgs(serial, "am", "start", "-a", "android.intent.action.VIEW", "-d", shellQuote(url));

export const vibrateArgs = (serial: string, ms: number): string[] =>
  shellArgs(serial, "cmd", "vibrator", "vibrate", String(ms));

export const vibrateCancelArgs = (serial: string): string[] =>
  shellArgs(serial, "cmd", "vibrator", "cancel");

/** 找手机：调大媒体音量（配合震动循环与铃声目录意图）。 */
export const volumeUpArgs = (serial: string): string[] =>
  shellArgs(serial, "cmd", "media_session", "dispatch", "volume", "up");

/* ---------------- 校验 ---------------- */

/** 手机端新建/重命名用的文件名校验：非空、不含路径分隔符与控制字符。 */
export function validateFileName(name: string): string | null {
  const clean = name.trim();
  if (!clean) return "名字不能为空";
  if (clean.includes("/") || clean.includes("\\")) return "名字不能包含 / 或 \\";
  if (/[\u0000-\u001f]/.test(clean)) return "名字包含非法字符";
  if (clean === "." || clean === "..") return "名字不合法";
  return null;
}

/** 配对/连接地址校验：host:port，端口 1–65535。返回错误文案或 null。 */
export function validateHostPort(address: string): string | null {
  const m = /^(\S+):(\d{1,5})$/.exec(address.trim());
  if (!m) return "地址格式应为 IP:端口，例如 192.168.1.10:37123";
  const port = Number(m[2]);
  if (port < 1 || port > 65535) return "端口应在 1–65535 之间";
  return null;
}

export const isApkPath = (path: string): boolean => path.toLowerCase().endsWith(".apk");

/* ---------------- 输出解析 ---------------- */

export interface ParsedDevice {
  serial: string;
  model: string;
  state: "device" | "unauthorized" | "offline" | "other";
}

/**
 * 解析 `adb devices -l`。serial 可能含空格（mDNS 名），
 * 因此以制表符后的状态词为界截取，而不是按空格切分。
 */
export function parseDevices(output: string): ParsedDevice[] {
  const devices: ParsedDevice[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line || line.startsWith("List of") || line.startsWith("*")) continue;
    const m = /^(.+?)[\t ]+(device|unauthorized|offline|recovery|sideload|bootloader)\b(.*)$/.exec(
      line,
    );
    if (!m) continue;
    const serial = (m[1] ?? "").trim();
    const stateWord = m[2] ?? "";
    const rest = m[3] ?? "";
    const modelMatch = /model:(\S+)/.exec(rest);
    devices.push({
      serial,
      model: modelMatch?.[1]?.replace(/_/g, " ") ?? "",
      state:
        stateWord === "device" || stateWord === "unauthorized" || stateWord === "offline"
          ? stateWord
          : "other",
    });
  }
  return devices;
}

export interface MdnsService {
  /** 服务实例名，如 adb-XXXX（扫码配对时与二维码里的 S: 对应） */
  name: string;
  /** _adb-tls-pairing._tcp 或 _adb-tls-connect._tcp */
  type: string;
  address: string;
}

/** 解析 `adb mdns services` 输出。 */
export function parseMdnsServices(output: string): MdnsService[] {
  const services: MdnsService[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("List of")) continue;
    // 形如：adb-abc123  _adb-tls-pairing._tcp  192.168.1.10:37123
    const m = /^(.+?)\s+(_adb-tls-(?:pairing|connect)\._tcp)\s+(\S+:\d+)$/.exec(line); // 名字可含空格，如 adb-XXX (2)
    if (!m) continue;
    services.push({ name: m[1] ?? "", type: m[2] ?? "", address: m[3] ?? "" });
  }
  return services;
}

export function parseBatteryLevel(output: string): number | null {
  for (const line of output.split(/\r?\n/)) {
    const m = /^\s*level:\s*(\d+)\s*$/.exec(line);
    if (m) return Number(m[1]);
  }
  return null;
}

/** 解析 `df -k /sdcard`，返回已用/总容量 GB。 */
export function parseDf(output: string): { usedGB: number; totalGB: number } | null {
  const lines = output.trim().split(/\r?\n/);
  const dataLine = lines[1];
  if (!dataLine) return null;
  const cols = dataLine.trim().split(/\s+/);
  const totalKB = Number(cols[1]);
  const usedKB = Number(cols[2]);
  if (!Number.isFinite(totalKB) || !Number.isFinite(usedKB) || totalKB <= 0) return null;
  return { usedGB: usedKB / 1024 / 1024, totalGB: totalKB / 1024 / 1024 };
}

export function parsePackages(output: string): string[] {
  const pkgs: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    const s = line.trim();
    if (s.startsWith("package:")) pkgs.push(s.slice("package:".length).trim());
  }
  return pkgs.filter(Boolean);
}

/** 解析 statScript 的输出；nameMode=basename 时只保留文件名（文件页），full 时保留完整路径（相册）。 */
export function parseStatOutput(output: string, nameMode: "basename" | "full"): PhoneFile[] {
  const entries: PhoneFile[] = [];
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split("|");
    if (parts.length < 4) continue;
    const [kind, mtimeRaw, sizeRaw, ...pathParts] = parts;
    const fullPath = pathParts.join("|");
    const mtime = Number(mtimeRaw);
    const size = Number(sizeRaw);
    entries.push({
      name: nameMode === "basename" ? (fullPath.split("/").pop() ?? fullPath) : fullPath,
      isDir: (kind ?? "").includes("directory"),
      mtime: Number.isFinite(mtime) && mtime > 0 ? mtime : null,
      size: Number.isFinite(size) ? size : 0,
    });
  }
  return entries;
}

/** 文件列表排序：文件夹在前，其余按修改时间倒序（未知时间排最后）。 */
export function sortPhoneFiles(entries: PhoneFile[]): PhoneFile[] {
  return [...entries].sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return (b.mtime ?? 0) - (a.mtime ?? 0);
  });
}

/** adb pair / connect 是否成功（adb 退出码不可靠，以输出文案为准）。 */
export const pairSucceeded = (output: string): boolean =>
  /successfully paired/i.test(output);
export const connectSucceeded = (output: string): boolean =>
  // \b 防止 "disconnected to" 里的 connected 被误判为连接成功。
  /\bconnected to/i.test(output) &&
  !/failed|cannot|unable|not connected|disconnected/i.test(output);

/** 序列号是否为无线连接（IP:端口或 mDNS 名）。 */
export const isWirelessSerial = (serial: string): boolean =>
  serial.includes("_tcp") || /^.+:\d+$/.test(serial);

/** 截图到手机相册目录（再 pull 回电脑）；screencap 路径由调用方拼好。 */
export const screenshotArgs = (serial: string, phonePath: string): string[] =>
  shellArgs(serial, "screencap", "-p", shellQuote(phonePath));

/** 通知媒体库扫描新文件，让图片尽快出现在相册里（best effort，失败不拦主流程）。 */
export const mediaScanArgs = (serial: string, phonePath: string): string[] =>
  shellArgs(
    serial,
    "am",
    "broadcast",
    "-a",
    "android.intent.action.MEDIA_SCANNER_SCAN_FILE",
    "-d",
    shellQuote(`file://${phonePath}`),
  );

/**
 * 查手机上单个文件的字节数（传图完整性校验）：toybox stat -c %s；
 * 文件不存在时 stat 报错、stdout 无纯数字，parseRemoteFileSize 返回 null。
 */
export const remoteFileSizeArgs = (serial: string, phonePath: string): string[] =>
  shellArgs(serial, "stat", "-c", "%s", shellQuote(phonePath));

/** 解析 stat -c %s 输出：整行纯数字才算大小，其余（报错/空）返回 null。 */
export function parseRemoteFileSize(output: string): number | null {
  const m = /^\s*(\d+)\s*$/m.exec(output);
  if (!m) return null;
  const size = Number(m[1]);
  return Number.isSafeInteger(size) && size >= 0 ? size : null;
}

/** 截图文件名：手机截图-20261231-083000.png（本地时间）。 */
export function screenshotFileName(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `手机截图-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}.png`;
}
