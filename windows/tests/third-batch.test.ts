import { describe, expect, it } from "vitest";

import {
  clampBarPosition,
  defaultBarPosition,
  dragBarPosition,
  mirrorBarStorageKey,
  parseBarPosition,
  serializeBarPosition,
} from "../src/lib/controls";
import {
  canStartMirror,
  currentDeviceTitle,
  sortDevicesForList,
} from "../src/lib/devices";
import { failureToast, humanizeError } from "../src/lib/feedback";
import { buildScrcpyArgs, effectiveQuality, mirrorSettingsForCount } from "../src/lib/mirror";
import { FEATURE_HOME, isTab, TABS } from "../src/lib/navigation";
import { DEFAULT_SETTINGS, type DeviceInfo } from "../src/lib/types";

const dev = (serial: string, model: string): DeviceInfo => ({
  serial,
  model,
  connType: "Wi-Fi",
  battery: 80,
  storageUsedGB: null,
  storageTotalGB: null,
});

describe("第三批：五类导航归类", () => {
  it("页签恰好连接/投屏/发送/同步/设置五类", () => {
    expect(TABS.map((t) => t.label)).toEqual(["连接", "投屏", "发送", "同步", "设置"]);
    expect(isTab("mirror")).toBe(true);
    expect(isTab("device")).toBe(false);
    expect(isTab("files")).toBe(false);
  });

  it("现有功能全部归位不丢失", () => {
    const homes = new Set(Object.values(FEATURE_HOME));
    expect(homes).toEqual(new Set(["connect", "mirror", "send", "sync", "settings"]));
    expect(FEATURE_HOME["打开手机应用"]).toBe("mirror");
    expect(FEATURE_HOME["文件管理与相册"]).toBe("send");
    expect(FEATURE_HOME["运行记录"]).toBe("settings");
    expect(Object.keys(FEATURE_HOME).length).toBeGreaterThanOrEqual(14);
  });
});

describe("第三批：投屏控制条可拖动定位记住位置", () => {
  it("位置序列化/解析往返，坏数据回 null", () => {
    expect(parseBarPosition(serializeBarPosition({ x: 12.4, y: 34.6 }))).toEqual({
      x: 12,
      y: 35,
    });
    expect(parseBarPosition(null)).toBeNull();
    expect(parseBarPosition("not json")).toBeNull();
    expect(parseBarPosition('{"x":"a","y":1}')).toBeNull();
    expect(mirrorBarStorageKey("192.168.1.10:37123")).toContain("192.168.1.10:37123");
  });

  it("拖动钳进视口，默认位底部居中且多开错开", () => {
    const vp = { width: 420, height: 800 };
    const bar = { width: 380, height: 52 };
    expect(clampBarPosition({ x: -50, y: 9999 }, vp, bar)).toEqual({ x: 8, y: 740 });
    expect(dragBarPosition({ x: 20, y: 700 }, 10, -30, vp, bar)).toEqual({ x: 30, y: 670 });
    const first = defaultBarPosition(vp, bar, 0);
    const second = defaultBarPosition(vp, bar, 1);
    expect(first.x).toBe(20);
    expect(second.y).toBeLessThan(first.y);
  });
});

describe("第三批：错误提示全人话", () => {
  it("协议/网络英文错误翻成人话不透传", () => {
    const cases: [string, string][] = [
      ["protocol fault (couldn't read status message) Undefined error: 0", "配对没完成"],
      ["failed to connect to '192.168.1.10:37123': No route to host", "连不上手机的网络地址"],
      ["Connection refused", "手机没响应"],
      ["error: device offline", "手机已断开"],
      ["adb: device unauthorized", "还没允许"],
      ["spawn scrcpy ENOENT", "没找到要用的程序"],
      ["Failed to fetch", "连不上本地服务"],
    ];
    for (const [raw, want] of cases) {
      const out = humanizeError(new Error(raw));
      expect(out).toContain(want);
      expect(out).not.toContain("protocol fault");
      expect(out).not.toContain("No route");
    }
  });

  it("中文提示原样保留，认不出的英文给通用人话", () => {
    expect(humanizeError("手机存储不够了")).toBe("手机存储不够了");
    const out = humanizeError("something weird happened xyz");
    expect(out).toContain("运行记录");
    expect(out).not.toContain("weird");
    expect(failureToast("发送", new Error("Connection refused"), "重试")).toContain("手机没响应");
  });
});

describe("第三批：多设备列表与多开投屏", () => {
  it("投屏中置顶、当前台其次，排序不改原数组", () => {
    const list = [dev("s1", "甲"), dev("s2", "乙"), dev("s3", "丙")];
    const sorted = sortDevicesForList(list, new Set(["s3"]), "s2");
    expect(sorted.map((d) => d.serial)).toEqual(["s3", "s2", "s1"]);
    expect(list.map((d) => d.serial)).toEqual(["s1", "s2", "s3"]);
    expect(currentDeviceTitle(list[0]!)).toBe("当前设备：甲");
    expect(currentDeviceTitle(null)).toContain("未连接");
  });

  it("上限 4 台：已开重启不占名额，第 5 台拒绝", () => {
    const four = new Set(["a", "b", "c", "d"]);
    expect(canStartMirror(four, "e")).toBe(false);
    expect(canStartMirror(four, "a")).toBe(true);
    expect(canStartMirror(new Set(["a"]), "b")).toBe(true);
  });

  it("多开画质自动降档：2 台封顶均衡，3-4 台流畅", () => {
    expect(effectiveQuality("清晰", 1)).toBe("清晰");
    expect(effectiveQuality("清晰", 2)).toBe("均衡");
    expect(effectiveQuality("均衡", 2)).toBe("均衡");
    expect(effectiveQuality("清晰", 3)).toBe("流畅");
    expect(effectiveQuality("均衡", 4)).toBe("流畅");
    const settings = mirrorSettingsForCount(DEFAULT_SETTINGS.mirror, 3);
    expect(settings.quality).toBe("流畅");
    expect(DEFAULT_SETTINGS.mirror.quality).toBe("流畅"); // 第六批：默认流畅低延迟
  });

  it("每台独立 scrcpy -s 与窗口标题带设备名", () => {
    const args = buildScrcpyArgs("192.168.1.11:37123", DEFAULT_SETTINGS.mirror, undefined, "TwinLink 双生 · 乙");
    expect(args.slice(0, 2)).toEqual(["-s", "192.168.1.11:37123"]);
    expect(args).toContain("TwinLink 双生 · 乙");
  });
});
