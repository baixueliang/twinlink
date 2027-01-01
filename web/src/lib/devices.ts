/**
 * 多设备管理（纯逻辑，可单测）：上限 4 台，列表切换，每台独立投屏（scrcpy -s）。
 * PairedDevice 是持久化的已配对记录（伴侣通道 host/port/token + adb serial），
 * 与轮询得到的在线状态分开存：离线设备仍在列表里，可点重连。
 */
import type { DeviceInfo } from "./types";

export const MAX_DEVICES = 4;

export interface PairedDevice {
  /** 稳定 id：优先 adb serial，没有时用 host */
  id: string;
  name: string;
  /** adb serial（IP:端口 / mDNS 名 / USB 序列号），未知为空串 */
  serial: string;
  /** 伴侣通道地址（手机局域网 IP），未知为空串 */
  host: string;
  /** 伴侣通道端口，默认 49322 */
  port: number;
  /** 伴侣 token（connect-request 确认后下发），未配对为空串 */
  token: string;
  /** 手机稳定身份（安卓持久化 UUID，扫码/connect-request 带回）；旧记录为空串 */
  deviceId?: string;
  lastSeen: number;
}

export const DEFAULT_PHONE_PORT = 49322;
export const DEFAULT_DESKTOP_PORT = 49321;

export function normalizePairedDevice(raw: unknown): PairedDevice | null {
  if (!raw || typeof raw !== "object") return null;
  const d = raw as Record<string, unknown>;
  const serial = typeof d.serial === "string" ? d.serial : "";
  const host = typeof d.host === "string" ? d.host : "";
  const id = typeof d.id === "string" && d.id ? d.id : serial || host;
  if (!id) return null;
  const port =
    typeof d.port === "number" && d.port >= 1 && d.port <= 65535
      ? Math.floor(d.port)
      : DEFAULT_PHONE_PORT;
  return {
    id,
    name: typeof d.name === "string" && d.name ? d.name : "Android 手机",
    serial,
    host,
    port,
    token: typeof d.token === "string" ? d.token : "",
    deviceId: typeof d.deviceId === "string" ? d.deviceId.trim().toLowerCase() : "",
    lastSeen: typeof d.lastSeen === "number" ? d.lastSeen : 0,
  };
}

export function parsePairedDevices(raw: unknown): PairedDevice[] {
  if (!Array.isArray(raw)) return [];
  const normalized: PairedDevice[] = [];
  for (const item of raw) {
    const dev = normalizePairedDevice(item);
    if (dev) normalized.push(dev);
  }
  // 历史数据可能同一台存了多条（mDNS serial 一条、IP:port 一条、旧 host
  // 一条）：按身份传递闭包折叠（甲~乙、乙~丙 => 三条一台），只合第一条
  // 会在合并丢弃乙的某个标识后让丙残留成第二台。token/host/优先 serial
  // 都保留，不让它在设备列表里再冒出一台离线机。
  const parent = normalized.map((_, i) => i);
  const find = (i: number): number => {
    let root = i;
    while (parent[root] !== root) root = parent[root]!;
    while (parent[i] !== root) {
      const next = parent[i]!;
      parent[i] = root;
      i = next;
    }
    return root;
  };
  for (let i = 0; i < normalized.length; i++) {
    for (let j = i + 1; j < normalized.length; j++) {
      if (!samePairedIdentity(normalized[i]!, normalized[j]!)) continue;
      const ra = find(i);
      const rb = find(j);
      if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb);
    }
  }
  const groups = new Map<number, PairedDevice[]>();
  normalized.forEach((dev, i) => {
    const root = find(i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root)!.push(dev);
  });
  return [...groups.values()]
    .slice(0, MAX_DEVICES)
    .map((group) =>
      group.reduce((acc, dev) => mergePairedRecord(acc, dev)),
    );
}

export interface UpsertResult {
  devices: PairedDevice[];
  /** 因上限被拒绝的新设备（已存在设备的更新不算拒绝） */
  rejected: boolean;
}

/** 加入/更新一台设备：同 id/host/serial/mDNS 标识视为同一台合并更新；新设备超上限拒绝。
 * incoming 可能同时桥接两条已有记录（一条对上 host、一条对上 mDNS 标识），
 * 须把传递闭包内全部记录并成一条，只合第一条会残留第二台。 */
export function upsertPairedDevice(
  devices: PairedDevice[],
  incoming: PairedDevice,
): UpsertResult {
  const matched = new Set<number>();
  let merged = incoming;
  // 身份池保留 incoming 与已匹配记录的原始标识：合并会丢弃次优先
  // serial（如 mDNS 名被 IP:port 顶掉），只拿合并结果比对会漏掉
  // 靠那个标识桥接的下一条，残留成第二台。
  const identityPool: PairedDevice[] = [incoming];
  let grew = true;
  while (grew) {
    grew = false;
    devices.forEach((d, i) => {
      if (matched.has(i)) return;
      if (!identityPool.some((p) => samePairedIdentity(d, p))) return;
      matched.add(i);
      identityPool.push(d);
      merged = mergePairedRecord(d, merged);
      grew = true;
    });
  }
  if (matched.size === 0) {
    if (devices.length >= MAX_DEVICES) return { devices, rejected: true };
    return { devices: [...devices, incoming], rejected: false };
  }
  const firstIdx = Math.min(...matched);
  merged = { ...merged, id: devices[firstIdx]!.id };
  const next: PairedDevice[] = [];
  devices.forEach((d, i) => {
    if (i === firstIdx) next.push(merged);
    else if (!matched.has(i)) next.push(d);
  });
  return { devices: next, rejected: false };
}

export function removePairedDevice(devices: PairedDevice[], id: string): PairedDevice[] {
  return devices.filter((d) => d.id !== id);
}

/**
 * 选当前活动设备：优先用户选中的在线设备，其次第一台在线，再其次选中但离线（展示重连），
 * 都没有返回 null。在线列表已按上限截断展示，超出的计数由调用方提示。
 */
export function pickActiveDevice(
  online: DeviceInfo[],
  selectedSerial: string,
): DeviceInfo | null {
  return (
    online.find((d) => deviceMatchesSerial(d, selectedSerial)) ?? online[0] ?? null
  );
}

/** 自动重连退避：5/10/20/30/60/120 秒循环封顶（与 Mac
 * reconnectBackoffSeconds 一致），不设次数上限（启动未连接
 * 也周期重试，手机晚开机/晚连 Wi-Fi 也能自己连上）。 */
export function reconnectDelayMs(attempt: number): number {
  const steps = [5_000, 10_000, 20_000, 30_000, 60_000, 120_000];
  const n = Math.max(1, Math.floor(attempt));
  return steps[Math.min(n - 1, steps.length - 1)]!;
}

/** 配对失效提示（四端统一）：mDNS 看得到手机却多次连不上时明说
 * 重新扫码一次、之后免扫，不只报「连接失败」。 */
export const PAIRING_EXPIRED_HINT =
  "配对已失效，点手机原生扫码重新配对一次，之后免扫";

/** 同步配对记录丢失、发现列表有手机时的一键恢复提示。 */
export const SYNC_PAIRING_LOST_HINT =
  "同步配对记录不在了：点下面「连接」，在手机上点允许确认即可恢复同步，不用扫码。";

/**
 * 自动重连候选：mDNS 当前广播地址优先（无线调试端口会轮换，旧
 * lastSerial 端口多半失效），历史 serial 只作兜底；去重保序，
 * 手动断开的与 mDNS 名/USB serial 不拿来 adb connect。
 */
export function reconnectCandidates(
  mdnsAddresses: readonly string[],
  historySerials: readonly string[],
  manuallyDisconnected: ReadonlySet<string> = new Set(),
): string[] {
  const out: string[] = [];
  for (const addr of mdnsAddresses) {
    if (addr && !out.includes(addr) && !manuallyDisconnected.has(addr))
      out.push(addr);
  }
  // mDNS 已广播同一 host 的当前端口时，历史旧端口必失效，不再每轮
  // 白试一遍（真机日志里旧端口 40553/46467 每 30 秒各拒一次）。
  const mdnsHosts = new Set(
    mdnsAddresses
      .filter((a) => a && !manuallyDisconnected.has(a))
      .map((a) => a.slice(0, a.lastIndexOf(":")))
      .filter(Boolean),
  );
  for (const serial of historySerials) {
    const host = serial.slice(0, serial.lastIndexOf(":"));
    if (
      serial.includes(":") && !serial.includes("_tcp") &&
      !out.includes(serial) &&
      !mdnsHosts.has(host) &&
      !manuallyDisconnected.has(serial)
    )
      out.push(serial);
  }
  return out;
}

/** 配对失效判定：mDNS 看得到手机，但对当前地址连续 connect 失败
 * ≥3 次——多半无线调试配对凭据失效（安卓安全机制，无法绕过）。 */
export function pairingExpiredSuspected(
  mdnsSeen: boolean,
  consecutiveMdnsFailures: number,
  lastFailureText = "",
): boolean {
  if (!mdnsSeen || consecutiveMdnsFailures < 3) return false;
  // 与 Mac 一致：refused/no route/host is down/timeout 是无线调试
  // 监听没开或网络不通（mDNS 旧广播残留），不是配对失效，不误诊喊扫码。
  const lower = lastFailureText.toLowerCase();
  const networkMarkers = [
    "connection refused", "no route to host", "host is down",
    "timed out", "timeout", "network is unreachable",
    "operation timed out",
    // Windows 中文系统 adb 报错不含英文标记，靠错误码/中文原文认：
    // 10061=积极拒绝（旧广播端口没人听）、10054=连接被重置。
    "10061", "10054", "积极拒绝", "connection reset",
  ];
  return !networkMarkers.some((m) => lower.includes(m));
}

/** 同一地址 connect 失败冷却：冷却内不重复刷，冷却过必须能重试
 * （旧版失败后永不重试同一地址是 bug）。 */
export const CONNECT_ATTEMPT_COOLDOWN_MS = 12_000;
export function connectAttemptOnCooldown(
  lastAttemptAt: number | undefined,
  now: number,
  cooldownMs: number = CONNECT_ATTEMPT_COOLDOWN_MS,
): boolean {
  return lastAttemptAt !== undefined && now - lastAttemptAt < cooldownMs;
}

/** 延迟展示：<1ms 显示 <1ms，未知显示 —。 */
export function formatLatency(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1) return "<1ms";
  return `${Math.round(ms)}ms`;
}

/* ---------------- 多设备列表 / 当前设备（第三批） ---------------- */

export const deviceDisplayName = (d: Pick<DeviceInfo, "model" | "serial">): string =>
  d.model || d.serial || "Android 手机";

/**
 * 设备列表排序：投屏中的置顶，其次当前设备，其余按名称。
 * 不改原数组（渲染层可直接用）。
 */
export function sortDevicesForList(
  devices: DeviceInfo[],
  mirroringSerials: ReadonlySet<string>,
  activeSerial: string,
): DeviceInfo[] {
  const rank = (d: DeviceInfo): number =>
    (mirroringSerialFor(d, mirroringSerials) ? 0 : 2) +
    (deviceMatchesSerial(d, activeSerial) ? 0 : 1);
  return [...devices].sort(
    (a, b) =>
      rank(a) - rank(b) ||
      deviceDisplayName(a).localeCompare(deviceDisplayName(b), "zh-CN"),
  );
}

/**
 * 还能不能再开一台投屏：已在投屏的重启不占新名额，上限 4 台。
 * aliases 是同一台手机的其他通道 serial（mDNS/IP 双通道合并后），
 * 任一通道已在投屏都算这台已在投，不再开第二扇窗。
 */
export function canStartMirror(
  mirroringSerials: ReadonlySet<string>,
  serial: string,
  max = MAX_DEVICES,
  aliases: readonly string[] = [],
): boolean {
  return (
    mirroringSerials.has(serial) ||
    aliases.some((s) => mirroringSerials.has(s)) ||
    mirroringSerials.size < max
  );
}


/**
 * 同步单通道（投屏没连、伴侣已配对）时挑一台可发同步内容的已配对设备：
 * 先挑 host 在本轮扫描结果里的；扫描一时没扫到（手机息屏/探活抖动）时，
 * 只有一台带 token 的已配对设备就用它试发（真离线时 HTTP 会失败并如实报错，
 * 不该因为扫描抖动就把内容暂存/说同步没通）。多台且都扫不到返回 null 不乱发。
 */
export function pickSyncPairedDevice(
  paired: readonly PairedDevice[],
  discoveredHosts: readonly string[],
): PairedDevice | null {
  const usable = paired.filter((p) => p.token && p.host);
  const seen = usable.find((p) => discoveredHosts.includes(p.host));
  if (seen) return seen;
  return usable.length === 1 ? usable[0]! : null;
}

/** 标题栏当前设备文案：投屏/发送/同步都作用于这台，界面明说。 */
export function currentDeviceTitle(device: DeviceInfo | null): string {
  return device ? `当前设备：${deviceDisplayName(device)}` : "当前设备：未连接";
}

/* ---------------- 同一台手机双通道去重（mDNS + IP:port） ----------------
 * adb devices 常同时列出同一台手机两条：mDNS 名
 * （adb-XXXX._adb-tls-connect._tcp）与 IP:port。两条都进列表就会
 * 显示两台同型号。mergeDeviceRows 按设备身份合并成一行：
 * 强身份（任一命中即同一台）：serial 相同、mDNS 中段标识 XXXX 相同、
 * IP host 相同、mDNS 服务表把 XXXX 解析到该 IP host；
 * 弱信号（强身份对不上时的兜底）：一条纯 mDNS + 一条纯 IP、型号相同、
 * 电量相同（都读到了）、存储不冲突，且配对关系唯一（1 对 1）才合并。
 * 两台真同型号手机没有共同身份（型号同但电量不同/未知、或候选不唯一）
 * 不合并；两条都带不同 mDNS 标识或不同 host 的更不合并。
 * 合并后 serial 保留优先通道（IP:port > USB > mDNS，IP 通道能推出
 * 伴侣 host、配对记录也按它对），serials 保存全部通道，投屏中/当前
 * 判断任一通道命中即可（投屏进程是按实际通道 serial 启动的，停投屏
 * 必须用那个 serial，不能只认优先 serial）。
 */

/** mDNS serial 的中段标识：adb-XXXX._adb-tls-connect._tcp -> xxxx；非 mDNS 返回空串。 */
export function mdnsIdentity(serial: string): string {
  const m = /^adb-(.+?)(?:\._adb-tls-(?:connect|pairing)\._tcp|\s+_adb-tls-(?:connect|pairing)\._tcp)$/i.exec(
    serial.trim(),
  );
  return m ? (m[1] ?? "").toLowerCase() : "";
}

/** IP:port serial 的 host（IPv6 带方括号也认）；mDNS/USB serial 返回空串。 */
export function hostOfSerial(serial: string): string {
  const s = serial.trim();
  if (!s || s.includes("_tcp")) return "";
  const v6 = /^\[(.+)\]:\d+$/.exec(s);
  if (v6) return (v6[1] ?? "").toLowerCase();
  const m = /^([^:\s]+):\d+$/.exec(s);
  return m ? (m[1] ?? "").toLowerCase() : "";
}

/** 一台设备的全部 adb 通道 serial（优先 serial 在前，去重去空）。 */
export function deviceSerials(
  d: Pick<DeviceInfo, "serial" | "serials">,
): string[] {
  return [...new Set([d.serial, ...(d.serials ?? [])].filter(Boolean))];
}

/** serial 是否属于这台设备（任一通道命中；空 serial 不命中）。 */
export function deviceMatchesSerial(
  d: Pick<DeviceInfo, "serial" | "serials">,
  serial: string,
): boolean {
  return Boolean(serial) && deviceSerials(d).includes(serial);
}

/** 这台设备正在投屏的实际通道 serial（任一通道命中），没在投返回 null。 */
export function mirroringSerialFor(
  d: Pick<DeviceInfo, "serial" | "serials">,
  mirroringSerials: ReadonlySet<string>,
): string | null {
  return deviceSerials(d).find((s) => mirroringSerials.has(s)) ?? null;
}

/** 通道优先序：IP:port（能推出 host）> USB > mDNS 名。 */
function serialRank(serial: string): number {
  if (hostOfSerial(serial)) return 0;
  if (mdnsIdentity(serial) || serial.includes("_tcp")) return 2;
  return 1;
}

/** 一组通道 serial 里挑优先的那个（同级保持原顺序）。 */
export function preferredSerial(serials: readonly string[]): string {
  let best = "";
  for (const s of serials) {
    if (s && (!best || serialRank(s) < serialRank(best))) best = s;
  }
  return best;
}

/** 两条已配对记录是否同一台：id/host/serial/mDNS 标识/IP host 任一对上。 */
function samePairedIdentity(a: PairedDevice, b: PairedDevice): boolean {
  // deviceId 都在时只认它：同机换 IP 重配合并，IP 被别的手机复用不误并。
  if (a.deviceId && b.deviceId) return a.deviceId === b.deviceId;
  if (a.id && a.id === b.id) return true;
  if (a.host && b.host && a.host.toLowerCase() === b.host.toLowerCase()) return true;
  if (a.serial && a.serial === b.serial) return true;
  const ma = mdnsIdentity(a.serial) || mdnsIdentity(a.id);
  const mb = mdnsIdentity(b.serial) || mdnsIdentity(b.id);
  if (ma && ma === mb) return true;
  const ha = hostOfSerial(a.serial);
  const hb = hostOfSerial(b.serial);
  if (ha && hb && ha === hb) return true;
  if (ha && b.host && ha === b.host.toLowerCase()) return true;
  if (hb && a.host && hb === a.host.toLowerCase()) return true;
  return false;
}

/** 合并两条同机配对记录：token/host 不丢，serial 留优先通道。 */
function mergePairedRecord(prev: PairedDevice, incoming: PairedDevice): PairedDevice {
  return {
    ...prev,
    name: incoming.name || prev.name,
    serial: preferredSerial([prev.serial, incoming.serial]),
    host:
      incoming.host ||
      prev.host ||
      hostOfSerial(incoming.serial) ||
      hostOfSerial(prev.serial),
    port: incoming.port || prev.port,
    token: incoming.token || prev.token,
    deviceId: incoming.deviceId || prev.deviceId || "",
    lastSeen: Math.max(prev.lastSeen, incoming.lastSeen),
  };
}

export interface MergeDeviceRowsOptions {
  /** adb mdns services 解析结果：把 mDNS 中段标识强绑定到 IP 地址。 */
  mdnsServices?: readonly { name: string; address: string }[];
}

const normalizeModel = (model: string): string =>
  model.trim().replace(/_/g, " ").replace(/\s+/g, " ").toLowerCase();

/** 弱信号配对：纯 mDNS 行 + 纯 IP 行，型号+电量相同、存储不冲突。 */
function weakSamePhone(a: DeviceInfo, b: DeviceInfo): boolean {
  const channels = (d: DeviceInfo) => {
    const serials = deviceSerials(d);
    return {
      mdns: serials.some((s) => mdnsIdentity(s)),
      ip: serials.some((s) => hostOfSerial(s)),
    };
  };
  const ca = channels(a);
  const cb = channels(b);
  const cross =
    (ca.mdns && !ca.ip && cb.ip && !cb.mdns) ||
    (cb.mdns && !cb.ip && ca.ip && !ca.mdns);
  if (!cross) return false;
  const model = normalizeModel(a.model);
  if (!model || model !== normalizeModel(b.model)) return false;
  if (a.battery === null || b.battery === null || a.battery !== b.battery)
    return false;
  const storageConflict =
    a.storageUsedGB !== null &&
    b.storageUsedGB !== null &&
    a.storageTotalGB !== null &&
    b.storageTotalGB !== null &&
    (Math.abs(a.storageUsedGB - b.storageUsedGB) > 0.05 ||
      Math.abs(a.storageTotalGB - b.storageTotalGB) > 0.05);
  return !storageConflict;
}

/**
 * 把 adb 在线设备行按身份去重合并：同一台手机只留一行，
 * serial 为优先通道、serials 为全部通道，其余字段取优先行、
 * 缺失时由同组其他行补。顺序按每组首次出现。
 */
export function mergeDeviceRows(
  rows: readonly DeviceInfo[],
  opts: MergeDeviceRowsOptions = {},
): DeviceInfo[] {
  const parent = rows.map((_, i) => i);
  const find = (i: number): number => {
    let root = i;
    while (parent[root] !== root) root = parent[root]!;
    while (parent[i] !== root) {
      const next = parent[i]!;
      parent[i] = root;
      i = next;
    }
    return root;
  };
  const union = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb);
  };

  // mDNS 服务表：中段标识 -> 解析到的地址（强身份桥）。
  const mdnsAddress = new Map<string, string>();
  for (const svc of opts.mdnsServices ?? []) {
    const id = svc.name.replace(/^adb-/i, "").toLowerCase();
    if (id && svc.address) mdnsAddress.set(id, svc.address);
  }

  // 强身份键：serial / mDNS 中段标识 / IP host 任一相同即同一台。
  const byKey = new Map<string, number>();
  rows.forEach((row, i) => {
    const keys = new Set<string>();
    for (const serial of deviceSerials(row)) {
      keys.add(`serial:${serial}`);
      const mdns = mdnsIdentity(serial);
      if (mdns) {
        keys.add(`mdns:${mdns}`);
        const address = mdnsAddress.get(mdns);
        if (address) {
          keys.add(`serial:${address}`);
          const host = hostOfSerial(address);
          if (host) keys.add(`host:${host}`);
        }
      }
      const host = hostOfSerial(serial);
      if (host) keys.add(`host:${host}`);
    }
    for (const key of keys) {
      const hit = byKey.get(key);
      if (hit === undefined) byKey.set(key, i);
      else union(hit, i);
    }
  });

  // 弱信号：只合并配对关系唯一的（两端都只有一个候选），
  // 两台同型号同电量时候选不唯一、宁可多显示一行也不误合并。
  // 已靠强身份合并成双通道的组不再参与弱合并：它和另一台的单通道行
  // 型号电量再像也是两台（组内已有 mDNS 标识/IP host 可证不同）。
  const groupChannels = new Map<number, { mdns: boolean; ip: boolean }>();
  rows.forEach((row, i) => {
    const root = find(i);
    const agg = groupChannels.get(root) ?? { mdns: false, ip: false };
    for (const serial of deviceSerials(row)) {
      if (mdnsIdentity(serial)) agg.mdns = true;
      if (hostOfSerial(serial)) agg.ip = true;
    }
    groupChannels.set(root, agg);
  });
  const weakNeighbors = new Map<number, Set<number>>();
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      if (find(i) === find(j) || !weakSamePhone(rows[i]!, rows[j]!)) continue;
      const ga = groupChannels.get(find(i))!;
      const gb = groupChannels.get(find(j))!;
      const complementary =
        (ga.mdns && !ga.ip && gb.ip && !gb.mdns) ||
        (gb.mdns && !gb.ip && ga.ip && !ga.mdns);
      if (!complementary) continue;
      // mDNS 服务表已把某行解析到具体 host、与另一行 host 对不上：
      // 有强证据是两台，弱信号不许推翻。
      const knownHosts = (row: DeviceInfo): Set<string> => {
        const hosts = new Set<string>();
        for (const serial of deviceSerials(row)) {
          const host = hostOfSerial(serial);
          if (host) hosts.add(host);
          const address = mdnsAddress.get(mdnsIdentity(serial));
          const addressHost = address ? hostOfSerial(address) : "";
          if (addressHost) hosts.add(addressHost);
        }
        return hosts;
      };
      const ha = knownHosts(rows[i]!);
      const hb = knownHosts(rows[j]!);
      if (ha.size && hb.size && ![...ha].some((h) => hb.has(h))) continue;
      for (const [from, to] of [
        [find(i), find(j)],
        [find(j), find(i)],
      ] as const) {
        if (!weakNeighbors.has(from)) weakNeighbors.set(from, new Set());
        weakNeighbors.get(from)!.add(to);
      }
    }
  }
  for (const [root, neighbors] of weakNeighbors) {
    if (neighbors.size !== 1) continue;
    const other = [...neighbors][0]!;
    if (weakNeighbors.get(other)?.size === 1) union(root, other);
  }

  const groups = new Map<number, DeviceInfo[]>();
  rows.forEach((row, i) => {
    const root = find(i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root)!.push(row);
  });

  return [...groups.values()].map((group) => {
    const allSerials = [...new Set(group.flatMap((d) => deviceSerials(d)))];
    const serial = preferredSerial(allSerials);
    const serials = [
      serial,
      ...allSerials
        .filter((s) => s !== serial)
        .sort((a, b) => serialRank(a) - serialRank(b)),
    ].filter(Boolean);
    // 字段优先取优先通道那行，缺的由同组其他行补（双通道信息合并）。
    const ordered = [...group].sort(
      (a, b) => serialRank(a.serial) - serialRank(b.serial),
    );
    const first = <K extends keyof DeviceInfo>(key: K): DeviceInfo[K] =>
      ordered.find((d) => d[key] !== null && d[key] !== "")?.[key] ??
      ordered[0]![key];
    return {
      serial,
      serials,
      model: first("model"),
      connType: ordered[0]!.connType,
      battery: first("battery"),
      storageUsedGB: first("storageUsedGB"),
      storageTotalGB: first("storageTotalGB"),
    };
  });
}

/**
 * 首轮轮询去重补查：同型号、一条纯 mDNS 一条纯 IP、且有电量未知的行，
 * 弱信号合并还判不了（mDNS 服务表又常为空），先给这些 serial 补查电量
 * 再合并，避免同一台手机首屏闪现两行（2026-12-31 网页版真机实测）。
 * 返回需要补查电量的 serial 列表（已知的跳过）。
 */
export function batteryDedupeCandidates(rows: readonly DeviceInfo[]): string[] {
  const out: string[] = [];
  for (const row of rows) {
    if (row.battery !== null) continue;
    const serials = deviceSerials(row);
    const isMdns = serials.some((s) => mdnsIdentity(s));
    const isIp = serials.some((s) => hostOfSerial(s));
    if (!isMdns && !isIp) continue;
    const model = normalizeModel(row.model);
    if (!model) continue;
    const hasCross = rows.some((other) => {
      if (other === row || normalizeModel(other.model) !== model) return false;
      const os = deviceSerials(other);
      return isMdns
        ? os.some((s) => hostOfSerial(s)) && !os.some((s) => mdnsIdentity(s))
        : os.some((s) => mdnsIdentity(s)) && !os.some((s) => hostOfSerial(s));
    });
    if (hasCross) out.push(row.serial);
  }
  return out;
}
