import { describe, expect, it } from "vitest";
import {
  AGENT_API_ADDRESS,
  buildCliExamples,
  buildHttpExamples,
  buildMcpConfig,
  buildSkillSentence,
} from "../src/lib/agent";
import { filterApps, toPhoneApps } from "../src/lib/apps";
import { dateGroupLabel, formatBytes, isAlbumMedia, isThumbnailable } from "../src/lib/format";
import { buildScrcpyArgs, recordFileName, recordFinishProblem } from "../src/lib/mirror";
import { generatePairingCredentials, qrPayload, randomToken } from "../src/lib/qr";
import { parseSettings } from "../src/lib/settings";
import { DEFAULT_SETTINGS } from "../src/lib/types";

describe("配对二维码", () => {
  it("payload 格式为 Android 无线调试标准", () => {
    expect(qrPayload("adb-AbC123", "XyZ78901")).toBe("WIFI:T:ADB;S:adb-AbC123;P:XyZ78901;;");
  });
  it("随机 token 长度与字符集（注入 rng 可复现）", () => {
    expect(randomToken(6, () => 0)).toBe("aaaaaa");
    expect(randomToken(8, () => 0.999)).toHaveLength(8);
    const cred = generatePairingCredentials(() => 0);
    expect(cred.service).toBe("adb-aaaaaa");
    expect(cred.payload).toBe("WIFI:T:ADB;S:adb-aaaaaa;P:aaaaaaaa;;");
  });
});

describe("scrcpy 参数", () => {
  const base = { quality: "均衡" as const, screenOff: false, stayAwake: true, clipboardSync: true, windowMode: "custom" as const };
  it("三档画质", () => {
    expect(buildScrcpyArgs("S", { ...base, quality: "流畅" })).toContain("1024");
    expect(buildScrcpyArgs("S", base)).toContain("1440");
    const clear = buildScrcpyArgs("S", { ...base, quality: "清晰" });
    expect(clear).toContain("1920");
    expect(clear).toContain("16M");
  });
  it("开关与录屏", () => {
    const args = buildScrcpyArgs(
      "S",
      { quality: "均衡", screenOff: true, stayAwake: false, clipboardSync: false, windowMode: "custom" as const },
      "C:\\录屏.mp4",
    );
    expect(args).toContain("--turn-screen-off");
    expect(args).not.toContain("--stay-awake");
    expect(args).toContain("--no-clipboard-autosync");
    expect(args.slice(-2)).toEqual(["--record", "C:\\录屏.mp4"]);
    expect(buildScrcpyArgs("S", base)).not.toContain("--record");
  });
  it("录屏文件名", () => {
    expect(recordFileName(new Date(2026, 11, 30, 21, 5, 9))).toBe("手机录屏-20261230-210509.mp4");
  });
});

describe("Agent 接入", () => {
  it("skill 标准句带路径", () => {
    const text = buildSkillSentence("/repo/skills/twinlink/SKILL.md");
    expect(text).toContain("请安装 TwinLink skill 并用它操作我的手机");
    expect(text).toContain("/repo/skills/twinlink/SKILL.md");
    expect(text).toContain("先读 SKILL.md 再执行");
    expect(buildSkillSentence(null)).toContain("GitHub");
  });
  it("MCP 配置是合法 JSON 且指向 mcp.mjs", () => {
    const config = JSON.parse(buildMcpConfig("/repo/agent")) as {
      mcpServers: { twinlink: { command: string; args: string[] } };
    };
    expect(config.mcpServers.twinlink.command).toBe("node");
    expect(config.mcpServers.twinlink.args[0]).toBe("/repo/agent/mcp.mjs");
    expect(buildMcpConfig(null)).toContain("<TwinLink目录>/agent/mcp.mjs");
  });
  it("CLI 示例含先查连接与危险确认", () => {
    const text = buildCliExamples("/repo/agent");
    expect(text).toContain("twinlink.mjs device-info");
    expect(text).toContain("--confirm");
  });
  it("HTTP 示例带地址与 token", () => {
    const text = buildHttpExamples({
      address: AGENT_API_ADDRESS,
      token: "abc123",
      standaloneRunning: true,
      agentDir: "/repo/agent",
      skillPath: null,
    });
    expect(text).toContain("http://127.0.0.1:49323/agent/v1");
    expect(text).toContain("Bearer abc123");
    expect(text).toContain("409");
  });
});

describe("应用列表", () => {
  it("第三方全收 + 常用系统应用装了才显示 + 中文名", () => {
    const apps = toPhoneApps(
      ["com.tencent.mm", "com.example.unknown"],
      ["com.tencent.mm", "com.example.unknown", "com.android.settings"],
    );
    expect(apps.map((a) => a.name)).toContain("微信");
    expect(apps.map((a) => a.name)).toContain("设置");
    expect(apps.map((a) => a.name)).toContain("Unknown");
    expect(toPhoneApps([], [])).toEqual([]);
  });
  it("搜索按名称与包名", () => {
    const apps = toPhoneApps(["com.tencent.mm"], ["com.tencent.mm"]);
    expect(filterApps(apps, "微")).toHaveLength(1);
    expect(filterApps(apps, "tencent")).toHaveLength(1);
    expect(filterApps(apps, "不存在")).toHaveLength(0);
  });
});

describe("设置解析防御", () => {
  it("空/坏数据回退默认", () => {
    expect(parseSettings(null)).toEqual(DEFAULT_SETTINGS);
    expect(parseSettings("{bad json")).toEqual(DEFAULT_SETTINGS);
    expect(parseSettings('{"mirror":{"quality":"不存在"}}').mirror.quality).toBe("流畅");
  });
  it("合法值保留，phoneDir 必须在 /sdcard 下", () => {
    const s = parseSettings(
      JSON.stringify({ adbPath: "D:\\adb.exe", phoneDir: "C:\\evil", lastSerial: "S1" }),
    );
    expect(s.adbPath).toBe("D:\\adb.exe");
    expect(s.phoneDir).toBe("/sdcard/Download");
    expect(s.lastSerial).toBe("S1");
  });
});

describe("格式化", () => {
  it("formatBytes", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5.0 MB");
    expect(formatBytes(-1)).toBe("—");
  });
  it("相册日期分组与媒体判断", () => {
    const now = new Date(2026, 11, 30, 12, 0, 0);
    expect(dateGroupLabel(now.getTime() / 1000, now)).toBe("今天");
    expect(dateGroupLabel(now.getTime() / 1000 - 86400, now)).toBe("昨天");
    expect(dateGroupLabel(null, now)).toBe("未知日期");
    expect(isAlbumMedia("/sdcard/DCIM/Camera/IMG_1.JPG")).toBe(true);
    expect(isAlbumMedia("/sdcard/DCIM/Camera/a.txt")).toBe(false);
    expect(isThumbnailable("a.jpg", 1000)).toBe(true);
    expect(isThumbnailable("a.mp4", 1000)).toBe(false);
    expect(isThumbnailable("a.jpg", 50_000_000)).toBe(false);
  });
});

describe("recordFinishProblem 录屏收尾对账（2026-12-31 真机回归）", () => {
  it("熄屏空 MP4（48 字节）/查不到文件判失败，不假报已保存", () => {
    expect(recordFinishProblem(48)).toContain("没录到画面");
    expect(recordFinishProblem(0)).toContain("没录到画面");
    expect(recordFinishProblem(null)).toContain("没找到");
  });
  it("正常录屏大小放行", () => {
    expect(recordFinishProblem(274462)).toBeNull();
    expect(recordFinishProblem(1024)).toBeNull();
  });
});
