/**
 * 连接区 6 种方式（纯逻辑，可单测）：扫描手机大卡主入口 + 宫格五种。
 * 两条通道分开说清、互不冒充：投屏（adb/scrcpy）与同步（伴侣协议）。
 * 设计依据 docs/connection-design.md。
 */
import {
  deviceSerials,
  hostOfSerial,
  mergeDeviceRows,
  type PairedDevice,
} from "./devices";
import type { DiscoveredPhone } from "./discovery";
import type { DeviceInfo } from "./types";

export type ConnectMethodId = "scan" | "native-qr" | "app-qr" | "code" | "usb" | "hotspot";
export type Channel = "mirror" | "sync" | "both";

export interface ConnectMethod {
  id: ConnectMethodId;
  title: string;
  channel: Channel;
  channelLabel: string;
  /** 一句话场景：什么情况下用这种方式 */
  scene: string;
}

export const CONNECT_METHODS: ConnectMethod[] = [
  {
    id: "scan",
    title: "扫描手机",
    channel: "both",
    channelLabel: "投屏 + 同步",
    scene: "同一 Wi-Fi 日常连接，点一台就连",
  },
  {
    id: "native-qr",
    title: "手机原生扫码",
    channel: "mirror",
    channelLabel: "只管投屏",
    scene: "第一次无线投屏，手机系统扫码配对",
  },
  {
    id: "app-qr",
    title: "App 扫码",
    channel: "sync",
    channelLabel: "只管同步",
    scene: "第一次开通知/剪贴板同步，手机 TwinLink 扫码",
  },
  {
    id: "code",
    title: "输入投屏码",
    channel: "mirror",
    channelLabel: "投屏（附同步备选码）",
    scene: "扫不了码时，手输地址和 6 位码",
  },
  {
    id: "usb",
    title: "USB 插线",
    channel: "mirror",
    channelLabel: "只管投屏",
    scene: "没 Wi-Fi、救急、第一次授权时插线",
  },
  {
    id: "hotspot",
    title: "热点直连",
    channel: "both",
    channelLabel: "投屏 + 同步",
    scene: "没路由器、户外、出差时用手机热点",
  },
];

/** 宫格五种（扫描手机是大卡主入口，不进宫格）。 */
export const GRID_METHODS: ConnectMethod[] = CONNECT_METHODS.filter((m) => m.id !== "scan");

export const methodById = (id: ConnectMethodId): ConnectMethod =>
  CONNECT_METHODS.find((m) => m.id === id) ?? CONNECT_METHODS[0]!;

/* ---------------- 扫描手机合并列表 ---------------- */

export interface ScanEntry {
  key: string;
  name: string;
  /** 伴侣通道地址（同步），未知为空串 */
  host: string;
  port: number;
  /** adb serial（投屏，优先通道），未知为空串 */
  serial: string;
  /** 同一台手机的全部 adb 通道 serial（mDNS + IP:port），当前/投屏判断任一命中 */
  serials: string[];
  /** 投屏通道是否已通（adb 在线） */
  mirrorOn: boolean;
  /** 同步通道是否已通（附近发现到伴侣广播，或已配对且刚发现） */
  syncOn: boolean;
  /** 是否已配对（有伴侣 token 或 adb 记录） */
  paired: boolean;
  battery: number | null;
  connType: string;
}

/** 名字归一化：只留字母/数字/汉字并小写，去掉空格/下划线/连字符差异（vivo_Y500 = vivo Y500）。 */
export function normalizedDeviceName(name: string): string {
  return name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

/** 一行算不算「已连接」：投屏通，或已配对且同步广播在线。 */
export const scanEntryConnected = (
  e: Pick<ScanEntry, "mirrorOn" | "syncOn" | "paired">,
): boolean => e.mirrorOn || (e.paired && e.syncOn);

/**
 * 第五批去重：已有一台同名设备连上时，隐藏同名的未连接旧广播/离线行，
 * 只显示已连接的那一台。手机换 IP 后旧广播（旧 host）与新连接同名并存，
 * 以前会冒出第二台「未连接」；现在旧行直接不进列表（不删配对记录，
 * 断开后它还会回来）。没有同名已连接时，未连接行照常显示可点连接；
 * 两台都连上的同名真机都保留；名字为空/归一化为空不按名字隐藏。
 */
export function hideStaleSameNameEntries(entries: ScanEntry[]): ScanEntry[] {
  const connectedNames = new Set(
    entries
      .filter(scanEntryConnected)
      .map((e) => normalizedDeviceName(e.name))
      .filter(Boolean),
  );
  // 任一通道连上/广播活着，同名离线旧行（旧 host 配对记录）隐藏：
  // 手机换 IP 后新广播在、旧配对行不在同一 host 时以前会冒出第二台。
  const liveNames = new Set(
    entries
      .filter((e) => e.mirrorOn || e.syncOn)
      .map((e) => normalizedDeviceName(e.name))
      .filter(Boolean),
  );
  if (connectedNames.size === 0 && liveNames.size === 0) return entries;
  return entries.filter((e) => {
    if (scanEntryConnected(e)) return true;
    const key = normalizedDeviceName(e.name);
    if (connectedNames.has(key)) return false;
    // 离线旧行（两通道都不通）只要有同名活广播/已连接行就藏；
    // 活广播本身不因同名被藏（同名多广播在 mergeScanList 先收拢成一台）。
    if (!e.mirrorOn && !e.syncOn && liveNames.has(key)) return false;
    return true;
  });
}

/**
 * 同一台手机多条广播收拢成一台：同名（归一化）发现记录只留一条，
 * 优先 host 对上已配对/已连接设备的那条（任一通道连上的就是它），
 * 其次先到的。名字为空不收拢（无法判定同机）。
 */
export function collapseSameNameBroadcasts(
  discovered: DiscoveredPhone[],
  knownHosts: ReadonlySet<string>,
): DiscoveredPhone[] {
  const byName = new Map<string, DiscoveredPhone>();
  const out: DiscoveredPhone[] = [];
  for (const p of discovered) {
    const key = normalizedDeviceName(p.name);
    if (!key) {
      out.push(p);
      continue;
    }
    const prev = byName.get(key);
    if (!prev) {
      byName.set(key, p);
      out.push(p);
    } else if (knownHosts.has(p.host.toLowerCase()) && !knownHosts.has(prev.host.toLowerCase())) {
      out[out.indexOf(prev)] = p;
      byName.set(key, p);
    }
  }
  return out;
}

/** 设备列表用：这个名字是否已有同名设备在线（离线旧行同名就隐藏，只留一台）。 */
export function hasConnectedSameName(
  name: string,
  connectedNames: readonly string[],
): boolean {
  const key = normalizedDeviceName(name);
  return (
    key.length > 0 &&
    connectedNames.some((n) => normalizedDeviceName(n) === key)
  );
}

/**
 * 合并三份名单成一份「扫描手机」列表：附近发现（同步）+ adb 设备（投屏）
 * + 已配对记录。同一台手机（host 或 serial 对上）合并成一行，
 * 两条通道状态分别标，不再两处列表各说各话；同名未连接旧广播隐藏
 * （见 hideStaleSameNameEntries）。
 */
export function mergeScanList(input: {
  discovered: DiscoveredPhone[];
  adbDevices: DeviceInfo[];
  paired: PairedDevice[];
}): ScanEntry[] {
  const entries: ScanEntry[] = [];
  const find = (host: string, serial: string): ScanEntry | undefined =>
    entries.find(
      (e) =>
        (serial && e.serials.includes(serial)) ||
        (host && e.host === host) ||
        (host && e.serials.some((s) => hostOfSerial(s) === host)) ||
        (serial && hostOfSerial(serial) && e.host === hostOfSerial(serial)),
    );

  // adb 双通道（mDNS 名 + IP:port 同一台）先按身份合并，只出一行；
  // host 从任一 IP 通道取，同步发现/配对记录才对得上这一行。
  for (const d of mergeDeviceRows(input.adbDevices)) {
    const serials = deviceSerials(d);
    entries.push({
      key: `adb:${d.serial}`,
      name: d.model || "Android 手机",
      host: serials.map(hostOfSerial).find(Boolean) ?? "",
      port: 49322,
      serial: d.serial,
      serials,
      mirrorOn: true,
      syncOn: false,
      paired: false,
      battery: d.battery,
      connType: d.connType,
    });
  }
  const knownHosts = new Set(
    [
      ...input.paired.map((d) => d.host?.toLowerCase()),
      ...entries.map((e) => e.host.toLowerCase()),
    ].filter(Boolean) as string[],
  );
  for (const p of collapseSameNameBroadcasts(input.discovered, knownHosts)) {
    const hit = find(p.host, "");
    if (hit) {
      hit.syncOn = true;
      hit.host = hit.host || p.host;
      hit.port = p.port || hit.port;
      if (!hit.name || hit.name === "Android 手机") hit.name = p.name || hit.name;
    } else {
      entries.push({
        key: `sync:${p.host}:${p.port}`,
        name: p.name || "Android 手机",
        host: p.host,
        port: p.port || 49322,
        serial: "",
        serials: [],
        mirrorOn: false,
        syncOn: true,
        paired: false,
        battery: null,
        connType: "Wi-Fi",
      });
    }
  }
  for (const d of input.paired) {
    const hit = find(d.host, d.serial);
    if (hit) {
      hit.paired = true;
      if (d.host && !hit.host) hit.host = d.host;
      if (d.serial && !hit.serial) hit.serial = d.serial;
      if (d.serial && !hit.serials.includes(d.serial)) hit.serials.push(d.serial);
      if (d.token && hit.syncOn) hit.syncOn = true;
    } else if (d.host || d.serial) {
      entries.push({
        key: `paired:${d.id}`,
        name: d.name || "Android 手机",
        host: d.host,
        port: d.port || 49322,
        serial: d.serial,
        serials: d.serial ? [d.serial] : [],
        mirrorOn: false,
        syncOn: false,
        paired: true,
        battery: null,
        connType: d.serial && !d.serial.includes(":") ? "USB" : "Wi-Fi",
      });
    }
  }
  // 在线的排前面（双通道 > 单通道 > 离线已配对），同级按名称。
  // 排序前先隐藏同名未连接旧广播：已连接那台是唯一一行。
  const score = (e: ScanEntry): number => (e.mirrorOn ? 2 : 0) + (e.syncOn ? 2 : 0);
  return hideStaleSameNameEntries(entries).sort(
    (a, b) => score(b) - score(a) || a.name.localeCompare(b.name, "zh-CN"),
  );
}

/** 通道状态一行话：投屏 通/未通 · 同步 通/未通（纯文字，不用字形图标）。 */
export function channelStatusText(e: Pick<ScanEntry, "mirrorOn" | "syncOn">): string {
  return `投屏 ${e.mirrorOn ? "通" : "未通"} · 同步 ${e.syncOn ? "通" : "未通"}`;
}

/** 连上后还缺哪条通道、下一步去哪补；两条都通返回 null。 */
export function missingChannelHint(e: Pick<ScanEntry, "mirrorOn" | "syncOn">): string | null {
  if (e.mirrorOn && e.syncOn) return null;
  if (e.syncOn && !e.mirrorOn)
    return "同步已连接，投屏还没配对：用手机系统「无线调试 → 使用二维码配对设备」扫电脑上的码完成一次，之后免扫。点这里去扫码。";
  if (e.mirrorOn && !e.syncOn)
    return "投屏已连接，同步还没配对：打开手机 TwinLink App 点「扫一扫」，扫电脑上的 App 扫码二维码（不是手机系统相机），通知和剪贴板就能同步。点这里去扫码。";
  return "两条通道都还没通：点连接，或换一种连接方式。";
}

/** 每种方式失败时的下一步（原因 + 下一步 + 换一种方式）。 */
export function connectFailureHint(id: ConnectMethodId): string {
  switch (id) {
    case "scan":
      return "扫不到先查：同一 Wi-Fi、关手机 VPN、代理局域网直连；还不行手动输手机 IP，或换热点直连/USB。";
    case "native-qr":
      return "扫不上先刷新二维码重试；还不行换「输入投屏码」，或插 USB 先授权。";
    case "app-qr":
      return "码过期会自动刷新；扫不了就手输 6 位码；不在同一 Wi-Fi 就换热点直连。";
    case "code":
      return "码错或过期不要反复试（会防刷）；IP 不通查同一 Wi-Fi 和代理直连，或换扫码/USB。";
    case "usb":
      return "识别不到换数据线/接口，查 USB 调试开关；Windows 可能缺厂商驱动；未授权在手机上点允许并勾「始终允许」。";
    case "hotspot":
      return "热点开不了去手机系统设置手动开；电脑加不进就手动选网络；连上扫不到查热点客户端隔离，或换 USB。";
  }
}

/* ---------------- 热点直连 ---------------- */

export interface HotspotInput {
  ssid: string;
  password: string;
}

/** 热点名/密码校验：SSID 1–32 字节，密码空（开放热点）或 8–63 位。 */
export function validateHotspot(input: HotspotInput): string | null {
  const ssid = input.ssid.trim();
  if (!ssid) return "先填手机热点名（手机开热点后屏幕上会显示）";
  if (new TextEncoder().encode(ssid).length > 32) return "热点名太长了（最多 32 字节）";
  const pw = input.password;
  if (pw && (pw.length < 8 || pw.length > 63)) return "热点密码应为 8–63 位（开放热点留空）";
  return null;
}

const xmlEscape = (s: string): string =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");

/** Windows WLAN 配置文件 XML（netsh wlan add profile 用），WPA2-PSK/AES 或开放网络。 */
export function buildWlanProfileXml(input: HotspotInput): string {
  const ssid = xmlEscape(input.ssid.trim());
  const hex = [...new TextEncoder().encode(input.ssid.trim())]
    .map((b) => b.toString(16).padStart(2, "0").toUpperCase())
    .join("");
  const security = input.password
    ? `<authEncryption><authentication>WPA2PSK</authentication><encryption>AES</encryption><useOneX>false</useOneX></authEncryption><sharedKey><keyType>passPhrase</keyType><protected>false</protected><keyMaterial>${xmlEscape(input.password)}</keyMaterial></sharedKey>`
    : `<authEncryption><authentication>open</authentication><encryption>none</encryption><useOneX>false</useOneX></authEncryption>`;
  return `<?xml version="1.0"?><WLANProfile xmlns="http://www.microsoft.com/networking/WLAN/profile/v1"><name>${ssid}</name><SSIDConfig><SSID><hex>${hex}</hex><name>${ssid}</name></SSID></SSIDConfig><connectionType>ESS</connectionType><connectionMode>manual</connectionMode><MSM><security>${security}</security></MSM></WLANProfile>`;
}

export const netshAddProfileArgs = (profilePath: string): string[] => [
  "wlan",
  "add",
  "profile",
  `filename=${profilePath}`,
  "user=current",
];

export const netshConnectArgs = (ssid: string): string[] => [
  "wlan",
  "connect",
  `name=${ssid.trim()}`,
  `ssid=${ssid.trim()}`,
];

/** netsh 输出是否像连接成功（中英文系统都认）。 */
export function netshConnectSucceeded(output: string): boolean {
  return /successfully|已成功|连接请求已成功/i.test(output);
}
