import { describe, expect, it } from "vitest";

import { mergeScanList } from "../src/lib/connect";
import {
  batteryDedupeCandidates,
  canStartMirror,
  deviceMatchesSerial,
  hostOfSerial,
  mdnsIdentity,
  mergeDeviceRows,
  mirroringSerialFor,
  parsePairedDevices,
  pickActiveDevice,
  pickSyncPairedDevice,
  sortDevicesForList,
  upsertPairedDevice,
  type PairedDevice,
} from "../src/lib/devices";
import type { DeviceInfo } from "../src/lib/types";

const MDNS = "adb-AbC123xYz._adb-tls-connect._tcp";
const IP = "192.168.1.10:40001";

const row = (serial: string, patch: Partial<DeviceInfo> = {}): DeviceInfo => ({
  serial,
  model: "vivo Y500",
  connType: serial.includes("_tcp") || serial.includes(":") ? "Wi-Fi" : "USB",
  battery: 80,
  storageUsedGB: null,
  storageTotalGB: null,
  ...patch,
});

const paired = (patch: Partial<PairedDevice>): PairedDevice => ({
  id: "x",
  name: "手机",
  serial: "",
  host: "",
  port: 49322,
  token: "",
  lastSeen: 0,
  ...patch,
});

describe("设备身份解析", () => {
  it("mDNS 中段标识与 IP host 提取", () => {
    expect(mdnsIdentity(MDNS)).toBe("abc123xyz");
    expect(mdnsIdentity("adb-AbC123xYz _adb-tls-pairing._tcp")).toBe("abc123xyz");
    expect(mdnsIdentity(IP)).toBe("");
    expect(mdnsIdentity("USB123")).toBe("");
    expect(hostOfSerial(IP)).toBe("192.168.1.10");
    expect(hostOfSerial("[fe80::1]:40001")).toBe("fe80::1");
    expect(hostOfSerial(MDNS)).toBe("");
    expect(hostOfSerial("USB123")).toBe("");
  });
});

describe("mergeDeviceRows 双通道去重", () => {
  it("mDNS 服务表强绑定：电量未知也合并，只显示一台，优先 IP serial", () => {
    const merged = mergeDeviceRows(
      [row(MDNS, { battery: null }), row(IP, { battery: 73 })],
      {
        mdnsServices: [
          { name: "adb-AbC123xYz", address: "192.168.1.10:40001" },
        ],
      },
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]?.serial).toBe(IP);
    expect(merged[0]?.serials).toEqual([IP, MDNS]);
    expect(merged[0]?.battery).toBe(73);
    expect(merged[0]?.model).toBe("vivo Y500");
  });

  it("无服务表时型号+电量弱信号合并 mDNS 与 IP 两行", () => {
    const merged = mergeDeviceRows([row(IP), row(MDNS)]);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.serial).toBe(IP);
    expect(merged[0]?.serials).toEqual([IP, MDNS]);
  });

  it("同 mDNS 中段标识、同 IP host 不同端口各自合并", () => {
    expect(
      mergeDeviceRows([
        row(MDNS),
        row("adb-AbC123xYz._adb-tls-pairing._tcp"),
      ]),
    ).toHaveLength(1);
    const sameHost = mergeDeviceRows([
      row("192.168.1.10:40001"),
      row("192.168.1.10:37123"),
    ]);
    expect(sameHost).toHaveLength(1);
    expect(sameHost[0]?.serial).toBe("192.168.1.10:40001");
    expect(sameHost[0]?.serials).toHaveLength(2);
  });

  it("两台真同型号无共同身份不误合并：电量不同/未知/IP 对 IP", () => {
    expect(
      mergeDeviceRows([row(MDNS, { battery: 80 }), row(IP, { battery: 61 })]),
    ).toHaveLength(2);
    expect(
      mergeDeviceRows([row(MDNS, { battery: null }), row(IP, { battery: null })]),
    ).toHaveLength(2);
    // 两台同型号同电量、都只有 IP 通道、host 不同：不是双通道，不合并。
    expect(
      mergeDeviceRows([row("192.168.1.10:40001"), row("192.168.1.11:40001")]),
    ).toHaveLength(2);
    // USB + IP 同型号同电量也不靠弱信号合并。
    expect(mergeDeviceRows([row("USB123"), row(IP)])).toHaveLength(2);
  });

  it("同型号同电量但候选不唯一（两台都双通道）不靠弱信号误合并，有服务表则正确配对", () => {
    const rows = [
      row("adb-AAAA._adb-tls-connect._tcp"),
      row("adb-BBBB._adb-tls-connect._tcp"),
      row("192.168.1.10:40001"),
      row("192.168.1.11:40001"),
    ];
    expect(mergeDeviceRows(rows)).toHaveLength(4);
    const merged = mergeDeviceRows(rows, {
      mdnsServices: [
        { name: "adb-AAAA", address: "192.168.1.10:40001" },
        { name: "adb-BBBB", address: "192.168.1.11:40001" },
      ],
    });
    expect(merged).toHaveLength(2);
    expect(merged.map((d) => d.serial)).toEqual([
      "192.168.1.10:40001",
      "192.168.1.11:40001",
    ]);
  });

  it("存储冲突时弱信号不合并；字段从双通道互补", () => {
    expect(
      mergeDeviceRows([
        row(MDNS, { storageUsedGB: 40, storageTotalGB: 128 }),
        row(IP, { storageUsedGB: 90, storageTotalGB: 256 }),
      ]),
    ).toHaveLength(2);
    const merged = mergeDeviceRows(
      [
        row(MDNS, { model: "", battery: 66, storageUsedGB: 40, storageTotalGB: 128 }),
        row(IP, { battery: null }),
      ],
      { mdnsServices: [{ name: "adb-AbC123xYz", address: IP }] },
    );
    expect(merged[0]).toMatchObject({
      serial: IP,
      model: "vivo Y500",
      battery: 66,
      storageUsedGB: 40,
      storageTotalGB: 128,
    });
  });

  it("服务表解析 host 与 IP 行对不上时，弱信号不推翻强证据", () => {
    const merged = mergeDeviceRows([row(MDNS), row("192.168.1.11:40001")], {
      mdnsServices: [{ name: "adb-AbC123xYz", address: "192.168.1.10:40001" }],
    });
    expect(merged).toHaveLength(2);
  });

  it("不同型号不合并，单行原样保留通道，顺序按首次出现", () => {
    const merged = mergeDeviceRows([
      row("USB123", { model: "甲" }),
      row(IP, { model: "乙" }),
      row(MDNS, { model: "丙" }),
    ]);
    expect(merged.map((d) => d.serial)).toEqual(["USB123", IP, MDNS]);
    expect(merged[0]?.serials).toEqual(["USB123"]);
  });
});

describe("合并后 mirroring/current 任一通道命中", () => {
  const merged = mergeDeviceRows([row(MDNS), row(IP)]);
  const other = row("192.168.1.11:40001", { model: "另一台", battery: 50 });

  it("当前设备按 mDNS 别名也能选中合并行", () => {
    expect(pickActiveDevice([...merged, other], MDNS)?.serial).toBe(IP);
    expect(deviceMatchesSerial(merged[0]!, MDNS)).toBe(true);
    expect(deviceMatchesSerial(merged[0]!, "192.168.1.99:1")).toBe(false);
  });

  it("投屏中按实际通道命中，排序置顶，重启不占新名额", () => {
    const mirroring = new Set([MDNS]);
    expect(mirroringSerialFor(merged[0]!, mirroring)).toBe(MDNS);
    const sorted = sortDevicesForList([other, ...merged], mirroring, other.serial);
    expect(sorted[0]?.serial).toBe(IP);
    // 已满 4 台时，这台任一通道已在投屏仍可重启；新设备被拒。
    const full = new Set([MDNS, "a", "b", "c"]);
    expect(canStartMirror(full, IP, 4, merged[0]?.serials)).toBe(true);
    expect(canStartMirror(full, "192.168.1.12:40001")).toBe(false);
  });
});

describe("扫描列表与配对记录双通道合并", () => {
  it("mergeScanList：mDNS+IP+发现+配对别名合成一行，双通道都标", () => {
    const entries = mergeScanList({
      discovered: [{ name: "vivo Y500", host: "192.168.1.10", port: 49322 }],
      adbDevices: [row(MDNS), row(IP)],
      paired: [paired({ id: MDNS, serial: MDNS, token: "tok" })],
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      serial: IP,
      host: "192.168.1.10",
      mirrorOn: true,
      syncOn: true,
      paired: true,
      battery: 80,
    });
    expect(entries[0]?.serials).toEqual(expect.arrayContaining([IP, MDNS]));
  });

  it("配对记录 mDNS 一条、IP 一条折叠成一条，token 不丢、serial 留 IP", () => {
    const first = upsertPairedDevice(
      [],
      paired({ id: MDNS, serial: MDNS, token: "tok" }),
    );
    // 无共同身份（mDNS 记录没 host、IP 记录新 id）无法判定同机，不误合并；
    // 实际流程 rememberPairedFromAdb 复用已有记录 id 更新（见下）。
    expect(
      upsertPairedDevice(
        first.devices,
        paired({ id: IP, serial: IP, host: "192.168.1.10" }),
      ).devices,
    ).toHaveLength(2);
    const second = upsertPairedDevice(
      first.devices,
      paired({ id: MDNS, serial: IP, host: "192.168.1.10" }),
    );
    expect(second.devices).toHaveLength(1);
    expect(second.devices[0]).toMatchObject({
      serial: IP,
      host: "192.168.1.10",
      token: "tok",
    });

    const parsed = parsePairedDevices([
      paired({ id: MDNS, serial: MDNS, token: "tok" }),
      paired({ id: IP, serial: IP, host: "192.168.1.10" }),
      paired({ id: "other", serial: "192.168.1.11:40001", host: "192.168.1.11" }),
    ]);
    // 历史两条同机记录靠 host/serial 身份折叠；注意 mDNS 与 IP 无共同身份时
    // parse 阶段只能靠已存 host 对上，这里 IP 记录带 host、mDNS 记录无 host，
    // 两条身份对不上则保留两条——upsert 时序合并才是主防线。
    expect(parsed.length).toBeGreaterThanOrEqual(2);
    const folded = parsePairedDevices([
      paired({ id: MDNS, serial: MDNS, host: "192.168.1.10", token: "tok" }),
      paired({ id: IP, serial: IP, host: "192.168.1.10" }),
    ]);
    expect(folded).toHaveLength(1);
    expect(folded[0]).toMatchObject({ serial: IP, token: "tok" });
  });
});

describe("pickSyncPairedDevice 同步单通道挑设备", () => {
  const paired = (host: string, token = "t"): PairedDevice => ({
    id: host,
    name: "V2506A",
    serial: "",
    host,
    port: 49322,
    token,
    lastSeen: 0,
  });
  it("扫描到哪台用哪台", () => {
    expect(
      pickSyncPairedDevice([paired("192.168.1.115"), paired("192.168.5.116")], ["192.168.5.116"])?.host,
    ).toBe("192.168.5.116");
  });
  it("扫描抖动没扫到时，唯一已配对设备仍可试发", () => {
    expect(pickSyncPairedDevice([paired("192.168.1.115")], [])?.host).toBe("192.168.1.115");
  });
  it("多台都扫不到不乱发；无 token 不算", () => {
    expect(pickSyncPairedDevice([paired("192.168.1.115"), paired("192.168.5.116")], [])).toBeNull();
    expect(pickSyncPairedDevice([paired("192.168.1.115", "")], ["192.168.1.115"])).toBeNull();
    expect(pickSyncPairedDevice([], [])).toBeNull();
  });
});

describe("配对记录去重传递闭包（2027-01-01 回归）", () => {
  it("incoming 桥接两条已有记录时并成一台，token 不丢", () => {
    const existing = [
      paired({ id: "a", serial: IP, host: "192.168.1.10", token: "tok-a" }),
      paired({ id: MDNS, serial: MDNS, host: "192.168.1.99" }),
      paired({ id: "other", serial: "192.168.1.11:40001", host: "192.168.1.11" }),
    ];
    const bridged = upsertPairedDevice(
      existing,
      paired({ id: MDNS, serial: MDNS, host: "192.168.1.10" }),
    );
    expect(bridged.devices).toHaveLength(2);
    expect(bridged.devices[0]).toMatchObject({ host: "192.168.1.10", token: "tok-a" });
  });

  it("parse 历史三条链式同机只留一条", () => {
    const parsed = parsePairedDevices([
      paired({ id: "a", serial: IP, host: "192.168.1.10", token: "tok" }),
      paired({ id: "b", serial: MDNS, host: "192.168.1.10" }),
      paired({ id: "c", serial: MDNS, host: "192.168.1.99" }),
    ]);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({ serial: IP, token: "tok" });
  });
});

describe("batteryDedupeCandidates 首轮去重补查（2026-12-31 真机回归）", () => {
  it("同型号 mDNS+IP 且电量未知：两行都补查，补齐后合并一台", () => {
    const rows = [row(MDNS, { battery: null }), row(IP, { battery: null })];
    expect(batteryDedupeCandidates(rows).sort()).toEqual([IP, MDNS].sort());
    const filled = rows.map((r) => ({ ...r, battery: 95 }));
    expect(mergeDeviceRows(filled)).toHaveLength(1);
  });
  it("电量已知不补查；单通道/不同型号不补查", () => {
    expect(batteryDedupeCandidates([row(MDNS), row(IP)])).toEqual([]);
    expect(batteryDedupeCandidates([row(MDNS, { battery: null })])).toEqual([]);
    expect(
      batteryDedupeCandidates([
        row(MDNS, { battery: null }),
        row(IP, { battery: null, model: "Pixel 9" }),
      ]),
    ).toEqual([]);
  });
});
