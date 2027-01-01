import { describe, expect, it } from "vitest";
import {
  adbConnectArgs,
  adbPairArgs,
  connectSucceeded,
  deleteArgs,
  installArgs,
  isApkPath,
  isWirelessSerial,
  keyeventArgs,
  launchAppArgs,
  openLinkArgs,
  pairSucceeded,
  parseBatteryLevel,
  parseDevices,
  parseDf,
  parseMdnsServices,
  parsePackages,
  parseStatOutput,
  pullArgs,
  pushArgs,
  pushArgsTo,
  renameArgs,
  shellQuote,
  sortPhoneFiles,
  statScript,
  validateFileName,
  validateHostPort,
} from "../src/lib/adb";

describe("adb 命令拼接", () => {
  it("pair/connect 地址去空格", () => {
    expect(adbPairArgs(" 192.168.1.10:37123 ", " 123456 ")).toEqual([
      "pair",
      "192.168.1.10:37123",
      "123456",
    ]);
    expect(adbConnectArgs("192.168.1.10:5555")).toEqual(["connect", "192.168.1.10:5555"]);
  });

  it("keyevent / 启动应用带 -s serial", () => {
    expect(keyeventArgs("ABC123", 4)).toEqual(["-s", "ABC123", "shell", "input", "keyevent", "4"]);
    expect(launchAppArgs("ABC123", "com.tencent.mm")).toContain("com.tencent.mm");
  });

  it("push/pull/install 路径含空格与中文不拆分", () => {
    expect(pushArgs("S", "C:\\我的 文件\\a b.txt", "/sdcard/Download")).toEqual([
      "-s", "S", "push", "C:\\我的 文件\\a b.txt", "/sdcard/Download/a b.txt",
    ]);
    // 回归（2026-12-31 真机）：中文文件名必须拼完整远端路径，
    // 只推到目录时 Windows adb 丢 basename 报 Is a directory。
    expect(pushArgs("S", "C:\\Temp\\粘贴二维码-20261231.png", "/sdcard/Pictures/TwinLink")).toEqual([
      "-s", "S", "push", "C:\\Temp\\粘贴二维码-20261231.png",
      "/sdcard/Pictures/TwinLink/粘贴二维码-20261231.png",
    ]);
    // 回归（2026-12-31 Windows 真机）：粘贴图片本机落盘名带时间戳前缀，
    // 手机端要用干净名时必须推到指定完整路径，与校验路径一致。
    expect(pushArgsTo("S", "C:\\cache\\1798730069508-粘贴二维码-20261231-231429.png", "/sdcard/Pictures/TwinLink/粘贴二维码-20261231-231429.png")).toEqual([
      "-s", "S", "push", "C:\\cache\\1798730069508-粘贴二维码-20261231-231429.png",
      "/sdcard/Pictures/TwinLink/粘贴二维码-20261231-231429.png",
    ]);
    expect(pullArgs("S", "/sdcard/Download/报告.pdf", "D:\\下载\\")).toEqual([
      "-s", "S", "pull", "/sdcard/Download/报告.pdf", "D:\\下载\\",
    ]);
    expect(installArgs("S", "C:\\a b.apk")).toEqual(["-s", "S", "install", "-r", "C:\\a b.apk"]);
  });

  it("shellQuote 处理空格与单引号", () => {
    expect(shellQuote("/sdcard/my file.txt")).toBe("'/sdcard/my file.txt'");
    expect(shellQuote("/sdcard/it's.txt")).toBe("'/sdcard/it'\\''s.txt'");
    expect(deleteArgs("S", "/sdcard/a b")).toEqual(["-s", "S", "shell", "rm", "-rf", "'/sdcard/a b'"]);
    expect(renameArgs("S", "/sdcard/旧 名", "/sdcard/新名")).toContain("'/sdcard/旧 名'");
    expect(openLinkArgs("S", "https://example.com/?a=1&b=2")).toContain("'https://example.com/?a=1&b=2'");
  });

  it("statScript 引用目录", () => {
    expect(statScript("/sdcard/Download")).toContain("'/sdcard/Download'/*");
    expect(statScript("/sdcard/Download")).toContain("stat -c '%F|%Y|%s|%n'");
  });
});

describe("校验", () => {
  it("文件名", () => {
    expect(validateFileName("报告.pdf")).toBeNull();
    expect(validateFileName("  ")).not.toBeNull();
    expect(validateFileName("a/b")).not.toBeNull();
    expect(validateFileName("a\\b")).not.toBeNull();
    expect(validateFileName("..")).not.toBeNull();
  });
  it("host:port", () => {
    expect(validateHostPort("192.168.1.10:37123")).toBeNull();
    expect(validateHostPort("192.168.1.10")).not.toBeNull();
    expect(validateHostPort("192.168.1.10:99999")).not.toBeNull();
    expect(validateHostPort("192.168.1.10:0")).not.toBeNull();
  });
  it("APK 与无线 serial 判断", () => {
    expect(isApkPath("C:\\x\\App.APK")).toBe(true);
    expect(isApkPath("C:\\x\\a.zip")).toBe(false);
    expect(isWirelessSerial("192.168.1.10:37123")).toBe(true);
    expect(isWirelessSerial("adb-abc._adb-tls-connect._tcp")).toBe(true);
    expect(isWirelessSerial("R5CX123ABC")).toBe(false);
  });
});

describe("输出解析", () => {
  it("devices：USB / Wi-Fi / unauthorized / mDNS 空格名", () => {
    const out = [
      "List of devices attached",
      "R5CX123ABC\tdevice product:panther model:Pixel_8 device:panther transport_id:1",
      "192.168.1.10:37123\tdevice product:demo model:Demo_Phone transport_id:2",
      "XYZ\tunauthorized transport_id:3",
      "",
    ].join("\n");
    const devices = parseDevices(out);
    expect(devices).toHaveLength(3);
    expect(devices[0]).toMatchObject({ serial: "R5CX123ABC", model: "Pixel 8", state: "device" });
    expect(devices[1]?.serial).toBe("192.168.1.10:37123");
    expect(devices[2]?.state).toBe("unauthorized");
    expect(parseDevices("List of devices attached\n\n")).toEqual([]);
  });

  it("mdns services 只认 adb-tls 服务", () => {
    const out = [
      "List of discovered mdns services",
      "adb-AbC123\t_adb-tls-pairing._tcp\t192.168.1.10:37123",
      "adb-XyZ789\t_adb-tls-connect._tcp\t192.168.1.10:40001",
      "someone\t_http._tcp\t192.168.1.20:80",
    ].join("\n");
    const services = parseMdnsServices(out);
    expect(services).toHaveLength(2);
    expect(services[0]).toEqual({
      name: "adb-AbC123",
      type: "_adb-tls-pairing._tcp",
      address: "192.168.1.10:37123",
    });
  });

  it("mdns 服务名带空格 (2) 也能解析", () => {
    const out = "adb-EXAMPLE123456-bKDmiO (2)\t_adb-tls-connect._tcp\t192.168.1.115:46467";
    expect(parseMdnsServices(out)).toEqual([
      { name: "adb-EXAMPLE123456-bKDmiO (2)", type: "_adb-tls-connect._tcp", address: "192.168.1.115:46467" },
    ]);
  });

  it("battery / df / packages", () => {
    expect(parseBatteryLevel("  AC powered: false\n  level: 86\n")).toBe(86);
    expect(parseBatteryLevel("no level here")).toBeNull();
    const df = parseDf("Filesystem 1K-blocks Used Available Use% Mounted on\n/dev/fuse 104857600 52428800 52428800 50% /sdcard\n");
    expect(df?.totalGB).toBeCloseTo(100);
    expect(df?.usedGB).toBeCloseTo(50);
    expect(parseDf("garbage")).toBeNull();
    expect(parsePackages("package:com.a\npackage:com.b\r\n")).toEqual(["com.a", "com.b"]);
  });

  it("stat 输出：目录/文件/路径含竖线与空格", () => {
    const out = [
      "directory|1700000000|4096|/sdcard/Download/子 文件夹",
      "regular file|1700001000|12345|/sdcard/Download/a|b.txt",
      "broken line",
    ].join("\n");
    const entries = parseStatOutput(out, "basename");
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ name: "子 文件夹", isDir: true, mtime: 1700000000 });
    expect(entries[1]?.name).toBe("a|b.txt");
    expect(parseStatOutput(out, "full")[1]?.name).toBe("/sdcard/Download/a|b.txt");
  });

  it("排序：文件夹在前、时间倒序", () => {
    const sorted = sortPhoneFiles([
      { name: "old.txt", isDir: false, mtime: 100, size: 1 },
      { name: "dir", isDir: true, mtime: 50, size: 0 },
      { name: "new.txt", isDir: false, mtime: 200, size: 1 },
    ]);
    expect(sorted.map((e) => e.name)).toEqual(["dir", "new.txt", "old.txt"]);
  });

  it("pair/connect 成功文案判断", () => {
    expect(pairSucceeded("Successfully paired to 192.168.1.10:37123 [guid=adb-x]")).toBe(true);
    expect(pairSucceeded("Failed: Unable to start pairing client")).toBe(false);
    expect(connectSucceeded("connected to 192.168.1.10:40001")).toBe(true);
    expect(connectSucceeded("already connected to 192.168.1.10:40001")).toBe(true);
    expect(connectSucceeded("failed to connect to 192.168.1.10:40001")).toBe(false);
    expect(connectSucceeded("cannot connect to 192.168.1.10:40001: Connection refused")).toBe(false);
  });
});
