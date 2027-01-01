/**
 * Windows bridge 的浏览器预览 mock 层测试。
 *
 * 无 Tauri 环境（浏览器打开/单测）时 bridge 走内置 mock 数据，
 * 这里验证 mock 返回形态与真后端契约一致、解析器能吃下 mock 输出，
 * 且 scrcpy/文件类副作用在 mock 下是安全的空操作。
 * 真 Tauri invoke 路径需在 Windows 真机/CI 验证，不在此覆盖。
 */
import { describe, expect, it } from "vitest";
import * as bridge from "../src/lib/bridge";
import {
  parseBatteryLevel,
  parseDevices,
  parseDf,
} from "../src/lib/adb";

describe("bridge mock（无 Tauri）", () => {
  it("isTauri 为 false，toolStatus 返回随包工具路径形态", async () => {
    expect(bridge.isTauri()).toBe(false);
    const status = await bridge.toolStatus("", "");
    expect(status.adb).toMatch(/adb\.exe$/);
    expect(status.scrcpy).toMatch(/scrcpy\.exe$/);
    expect(status.adbSource).toBe("bundled");
    expect(status.scrcpySource).toBe("bundled");
  });

  it("runCommand devices/battery/df 的 mock 输出可被解析器解析", async () => {
    const devices = await bridge.runCommand("adb.exe", ["devices", "-l"]);
    expect(devices.code).toBe(0);
    const parsed = parseDevices(devices.stdout);
    // mock 预览含两台设备，多设备列表/多开控制条可完整预览。
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({ state: "device", model: "Demo Phone" });
    expect(parsed[1]).toMatchObject({ state: "device", model: "Demo Phone 2" });

    const battery = await bridge.runCommand("adb.exe", [
      "-s", "192.168.1.10:37123", "shell", "dumpsys", "battery",
    ]);
    expect(parseBatteryLevel(battery.stdout)).toBe(86);

    const df = await bridge.runCommand("adb.exe", [
      "-s", "192.168.1.10:37123", "shell", "df", "-k", "/sdcard",
    ]);
    expect(parseDf(df.stdout)?.totalGB).toBeGreaterThan(0);
  });

  it("runCommand 未知命令返回空成功（mock 兜底），reg query 有代理样例", async () => {
    const unknown = await bridge.runCommand("adb.exe", ["pair", "1.2.3.4:5555", "123456"]);
    expect(unknown).toEqual({ code: 0, stdout: "", stderr: "" });

    const reg = await bridge.runCommand("reg.exe", [
      "query",
      "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
    ]);
    expect(reg.stdout).toContain("ProxyEnable");
    expect(reg.stdout).toContain("127.0.0.1:7897");
  });

  it("scrcpy 启停/查询与文件副作用在 mock 下为空操作不抛错", async () => {
    await expect(
      bridge.startScrcpy("scrcpy.exe", ["-s", "x"], "adb.exe"),
    ).resolves.toBeUndefined();
    await expect(bridge.scrcpyRunning()).resolves.toBe(false);
    await expect(bridge.stopScrcpy()).resolves.toBeUndefined();
    await expect(bridge.revealInExplorer("C:\\Users\\you\\Desktop")).resolves.toBeUndefined();
    await expect(bridge.prepareDir("C:\\cache\\thumbs")).resolves.toBeUndefined();
    await expect(bridge.refreshProxySettings()).resolves.toBeUndefined();
    await expect(bridge.pickFiles(["apk"])).resolves.toEqual([]);
  });

  it("knownDirs/joinPath/fileSrc 的 mock 形态", async () => {
    const dirs = await bridge.knownDirs();
    expect(dirs.desktop).toContain("Desktop");
    expect(dirs.downloads).toContain("Downloads");
    await expect(bridge.joinPath(dirs.downloads, "报告.pdf")).resolves.toBe(
      `${dirs.downloads}\\报告.pdf`,
    );
    expect(bridge.fileSrc("C:\\cache\\thumb.jpg")).toBe("");
  });
});
