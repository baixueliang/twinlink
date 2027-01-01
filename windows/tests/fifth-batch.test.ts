import { describe, expect, it } from "vitest";

import { parseRemoteFileSize, remoteFileSizeArgs } from "../src/lib/adb";
import {
  hasConnectedSameName,
  hideStaleSameNameEntries,
  mergeScanList,
  normalizedDeviceName,
  type ScanEntry,
} from "../src/lib/connect";
import {
  dragBarPosition,
  MIRROR_NAV_ICONS,
  MIRROR_SIDE_ICONS,
  MIRROR_STOP_ICON,
  NAV_CONTROL_IDS,
  SIDE_CONTROL_IDS,
} from "../src/lib/controls";
import type { PairedDevice } from "../src/lib/devices";
import {
  emptyImageProblem,
  IMAGE_PUSH_MAX_ATTEMPTS,
  imageIntegrityProblem,
  imageIntegrityVerdict,
} from "../src/lib/transfer";
import type { DeviceInfo } from "../src/lib/types";

const adbDevice = (serial: string, model: string): DeviceInfo => ({
  serial,
  model,
  connType: "Wi-Fi",
  battery: 80,
  storageUsedGB: null,
  storageTotalGB: null,
});

const paired = (patch: Partial<PairedDevice>): PairedDevice => ({
  id: "x",
  name: "vivo Y500",
  serial: "",
  host: "",
  port: 49322,
  token: "",
  lastSeen: 0,
  ...patch,
});

const entry = (patch: Partial<ScanEntry>): ScanEntry => ({
  key: "k",
  name: "vivo Y500",
  host: "",
  port: 49322,
  serial: "",
  serials: [],
  mirrorOn: false,
  syncOn: false,
  paired: false,
  battery: null,
  connType: "Wi-Fi",
  ...patch,
});

describe("第五批 1：设备去重——已连接隐藏同名未连接旧广播", () => {
  it("手机换 IP：已连接 + 同名旧广播（旧 host）只显示一台", () => {
    const entries = mergeScanList({
      discovered: [{ name: "vivo Y500", host: "192.168.1.99", port: 49322 }],
      adbDevices: [adbDevice("192.168.1.10:37123", "vivo Y500")],
      paired: [],
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ mirrorOn: true, host: "192.168.1.10" });
  });

  it("同名离线已配对旧行也隐藏；名字写法不同（下划线/大小写）也算同名", () => {
    const entries = mergeScanList({
      discovered: [],
      adbDevices: [adbDevice("192.168.1.10:37123", "vivo Y500")],
      paired: [paired({ id: "old", name: "VIVO_Y500", host: "192.168.1.99", token: "t" })],
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]?.mirrorOn).toBe(true);
  });

  it("没有同名已连接时未连接广播照常显示；异名未连接不误藏", () => {
    const onlyBroadcast = mergeScanList({
      discovered: [{ name: "vivo Y500", host: "192.168.1.99", port: 49322 }],
      adbDevices: [],
      paired: [],
    });
    expect(onlyBroadcast).toHaveLength(1);
    expect(onlyBroadcast[0]?.syncOn).toBe(true);

    const otherName = mergeScanList({
      discovered: [{ name: "另一台手机", host: "192.168.1.99", port: 49322 }],
      adbDevices: [adbDevice("192.168.1.10:37123", "vivo Y500")],
      paired: [],
    });
    expect(otherName).toHaveLength(2);
  });

  it("两台同名都连上都保留；同步已配对在线也算已连接、藏同名旧广播", () => {
    const both = hideStaleSameNameEntries([
      entry({ key: "a", mirrorOn: true }),
      entry({ key: "b", mirrorOn: true }),
      entry({ key: "c", syncOn: true }),
    ]);
    expect(both.map((e) => e.key)).toEqual(["a", "b"]);

    const syncConnected = hideStaleSameNameEntries([
      entry({ key: "a", syncOn: true, paired: true }),
      entry({ key: "old", syncOn: true }),
    ]);
    expect(syncConnected.map((e) => e.key)).toEqual(["a"]);
  });

  it("名字归一化与设备列表同名判断", () => {
    expect(normalizedDeviceName("vivo_Y500 ")).toBe("vivoy500");
    expect(normalizedDeviceName("我的 手机-1")).toBe("我的手机1");
    expect(hasConnectedSameName("VIVO Y500", ["vivo_Y500"])).toBe(true);
    expect(hasConnectedSameName("另一台", ["vivo Y500"])).toBe(false);
    expect(hasConnectedSameName("", ["vivo Y500"])).toBe(false);
  });
});

describe("第五批 2/3/4：投屏控制可拖动、事件穿透、只图标", () => {
  it("底部三键顺序与语义图标名，无小三角", () => {
    expect(NAV_CONTROL_IDS.map((id) => MIRROR_NAV_ICONS[id])).toEqual(["recents", "home", "back"]);
    const icons = [
      ...Object.values(MIRROR_NAV_ICONS),
      ...Object.values(MIRROR_SIDE_ICONS),
      MIRROR_STOP_ICON,
            ];
    for (const icon of icons) expect(icon).not.toMatch(/[◁⌃⌄▲▼△▽]/u);
  });

  it("侧边键都有语义图标名（Iconoir 为主、power 为 Lucide 补）", () => {
    for (const id of SIDE_CONTROL_IDS) {
      expect(MIRROR_SIDE_ICONS[id]).toMatch(/^[a-z0-9-]+$/);
    }
    expect(MIRROR_STOP_ICON).toBe("square");
  });

  it("拖动钳进视口不拖丢", () => {
    const vp = { width: 420, height: 760 };
    const unit = { width: 340, height: 380 };
    expect(dragBarPosition({ x: 40, y: 370 }, 30, -50, vp, unit)).toEqual({
      x: 70,
      y: 320,
    });
    expect(dragBarPosition({ x: 40, y: 370 }, 9999, 9999, vp, unit)).toEqual({
      x: 72,
      y: 372,
    });
    expect(dragBarPosition({ x: 40, y: 370 }, -9999, -9999, vp, unit)).toEqual({
      x: 8,
      y: 8,
    });
  });

  it("源码回归：一体单元穿透、手柄拖动、悬停提示、图标无文字", async () => {
    const { readFileSync } = await import("node:fs");
    const app = readFileSync(new URL("../src/app.ts", import.meta.url), "utf8");
    const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
    // 一体单元 + 手柄拖动 + 双击回默认位 + 按设备记位置
    expect(app).toContain('class: "mirror-unit"');
    expect(app).toContain('class: "mirror-grip"');
    expect(app).toContain("attachMirrorDrag(titlebar, unit, target)");
    expect(app).toContain("mirrorBarStorageKey(target)");
    expect(app).toContain('grip.addEventListener("dblclick"');
    // 只图标：侧边/停投屏不渲染文字 span，名称走 data-tip + aria-label
    expect(app).toContain("MIRROR_SIDE_ICONS[id]");
    expect(app).toContain('"data-tip": label');
    expect(app).not.toContain("⌃ 展开");
    expect(app).not.toContain("⌄ 收起");
    expect(app).not.toContain("◁○▢");
    // CSS：单元空白穿透、子元素吃点击、悬停提示、拖动光标
    expect(css).toContain(".mirror-unit {");
    expect(css).toContain("pointer-events: none;");
    expect(css).toContain(".mirror-unit > * { pointer-events: auto; }");
    expect(css).toContain(".mirror-unit [data-tip]::after");
    expect(css).toContain(".mirror-side [data-tip]::after");
    expect(css).toContain("cursor: grab;");
    expect(css).toContain("@keyframes mirror-pop");
  });
});

describe("第五批 5：传图空文件校验、完整性对账、失败重试不落 0 字节", () => {
  it("空文件发送前拦截，未知大小放行到对账", () => {
    expect(emptyImageProblem("a.jpg", 0)).toContain("空文件（0 字节）");
    expect(emptyImageProblem("a.jpg", 123)).toBeNull();
    expect(emptyImageProblem("a.jpg", null)).toBeNull();
  });

  it("完整性判定：一致 ok，0 字节/截断/查不到重试，用完次数 fail", () => {
    expect(imageIntegrityVerdict({ expectedSize: 100, remoteSize: 100, attempt: 1 })).toBe("ok");
    expect(imageIntegrityVerdict({ expectedSize: null, remoteSize: 100, attempt: 1 })).toBe("ok");
    expect(imageIntegrityVerdict({ expectedSize: 100, remoteSize: 0, attempt: 1 })).toBe("retry");
    expect(imageIntegrityVerdict({ expectedSize: 100, remoteSize: 40, attempt: 2 })).toBe("retry");
    expect(imageIntegrityVerdict({ expectedSize: 100, remoteSize: null, attempt: 1 })).toBe("retry");
    expect(
      imageIntegrityVerdict({
        expectedSize: 100,
        remoteSize: 0,
        attempt: IMAGE_PUSH_MAX_ATTEMPTS,
      }),
    ).toBe("fail");
    expect(IMAGE_PUSH_MAX_ATTEMPTS).toBe(3);
  });

  it("手机端大小命令与解析：纯数字才算，报错返回 null", () => {
    expect(remoteFileSizeArgs("s1", "/sdcard/Pictures/TwinLink/a b.jpg")).toEqual([
      "-s",
      "s1",
      "shell",
      "stat",
      "-c",
      "%s",
      "'/sdcard/Pictures/TwinLink/a b.jpg'",
    ]);
    expect(parseRemoteFileSize("12345\n")).toBe(12345);
    expect(parseRemoteFileSize("0")).toBe(0);
    expect(parseRemoteFileSize("stat: '/x': No such file or directory")).toBeNull();
    expect(parseRemoteFileSize("")).toBeNull();
  });

  it("完整性失败文案说清期望与实际", () => {
    expect(imageIntegrityProblem("a.jpg", 100, 0)).toContain("0 字节");
    expect(imageIntegrityProblem("a.jpg", 100, 40)).toContain("源 100 字节");
    expect(imageIntegrityProblem("a.jpg", 100, null)).toContain("查不到");
  });

  it("源码回归：push 后对账、删残重试、空文件不暂存不落盘", async () => {
    const { readFileSync } = await import("node:fs");
    const app = readFileSync(new URL("../src/app.ts", import.meta.url), "utf8");
    expect(app).toContain("pushImageVerified(deviceSerial, localPath, named.name, file.size)");
    expect(app).toContain("pushImageVerified(deviceSerial, path, name, expectedSize)");
    expect(app).toContain("remoteFileSizeArgs(deviceSerial, phonePath)");
    expect(app).toContain("deleteArgs(deviceSerial, phonePath)");
    expect(app).toContain("emptyImageProblem(file.name");
    const bridge = readFileSync(new URL("../src/lib/bridge.ts", import.meta.url), "utf8");
    expect(bridge).toContain("file.size <= 0");
    expect(bridge).toContain("localFileSize");
  });
});
