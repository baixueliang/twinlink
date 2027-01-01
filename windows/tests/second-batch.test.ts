import { describe, expect, it } from "vitest";

import { AGENT_SENTENCE, buildAgentSentence } from "../src/lib/agent";
import {
  buildWlanProfileXml,
  channelStatusText,
  CONNECT_METHODS,
  connectFailureHint,
  GRID_METHODS,
  mergeScanList,
  missingChannelHint,
  netshAddProfileArgs,
  netshConnectArgs,
  netshConnectSucceeded,
  validateHotspot,
} from "../src/lib/connect";
import type { PairedDevice } from "../src/lib/devices";
import { failureToast, humanAgentStatus, progressLabel, progressPercent } from "../src/lib/feedback";
import {
  addBypass,
  DEFAULT_USER_PROXY,
  normalizeUserProxy,
  parseSystemProxyServer,
  removeBypass,
  shouldBypass,
  userProxySummary,
  validateUserProxy,
} from "../src/lib/proxy";
import {
  enqueueSend,
  parseSendQueue,
  planSendFile,
  planSendText,
  receiptText,
  SEND_HINT,
  SEND_SUBTITLE,
  SEND_TITLE,
  partitionSendQueue,
  sendRoute,
  serializeSendQueue,
} from "../src/lib/sendbox";
import type { DeviceInfo } from "../src/lib/types";

const adbDevice = (serial: string, model = "Pixel"): DeviceInfo => ({
  serial,
  model,
  connType: serial.includes(":") ? "Wi-Fi" : "USB",
  battery: 80,
  storageUsedGB: null,
  storageTotalGB: null,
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

describe("连接区 6 种", () => {
  it("扫描大卡 + 宫格五种，每格标通道与场景，两个扫码不合并", () => {
    expect(CONNECT_METHODS).toHaveLength(6);
    expect(GRID_METHODS.map((m) => m.id)).toEqual([
      "native-qr",
      "app-qr",
      "code",
      "usb",
      "hotspot",
    ]);
    for (const m of CONNECT_METHODS) {
      expect(m.channelLabel.length).toBeGreaterThan(0);
      expect(m.scene.length).toBeGreaterThan(0);
      expect(connectFailureHint(m.id).length).toBeGreaterThan(10);
    }
    expect(CONNECT_METHODS.find((m) => m.id === "native-qr")?.channel).toBe("mirror");
    expect(CONNECT_METHODS.find((m) => m.id === "app-qr")?.channel).toBe("sync");
    expect(CONNECT_METHODS.find((m) => m.id === "hotspot")?.channel).toBe("both");
  });

  it("合并列表：同一台手机发现+adb+已配对合成一行，双通道都标", () => {
    const entries = mergeScanList({
      discovered: [{ name: "vivo Y500", host: "192.168.1.10", port: 49322 }],
      adbDevices: [adbDevice("192.168.1.10:37123", "vivo Y500")],
      paired: [paired({ id: "192.168.1.10", host: "192.168.1.10", token: "t" })],
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ mirrorOn: true, syncOn: true, paired: true, battery: 80 });
    expect(channelStatusText(entries[0]!)).toBe("投屏 通 · 同步 通");
    expect(missingChannelHint(entries[0]!)).toBeNull();
  });

  it("只有同步/只有投屏时给出补齐引导，离线已配对也列出", () => {
    const entries = mergeScanList({
      discovered: [{ name: "A", host: "192.168.1.11", port: 49322 }],
      adbDevices: [adbDevice("USB123", "B")],
      paired: [paired({ id: "old", name: "旧手机", host: "192.168.1.99", token: "t" })],
    });
    expect(entries).toHaveLength(3);
    const syncOnly = entries.find((e) => e.name === "A")!;
    expect(syncOnly.syncOn).toBe(true);
    expect(missingChannelHint(syncOnly)).toContain("无线调试"); // 第四批：写清手机系统扫码
    const mirrorOnly = entries.find((e) => e.name === "B")!;
    expect(missingChannelHint(mirrorOnly)).toContain("手机 TwinLink App"); // 第四批：写清需 App 扫码
    const offline = entries.find((e) => e.name === "旧手机")!;
    expect(offline).toMatchObject({ mirrorOn: false, syncOn: false, paired: true });
  });

  it("热点校验与 WLAN 配置 XML（转义、开放/WPA2）", () => {
    expect(validateHotspot({ ssid: "", password: "" })).toContain("热点名");
    expect(validateHotspot({ ssid: "TwinLink", password: "short" })).toContain("8–63");
    expect(validateHotspot({ ssid: "TwinLink", password: "12345678" })).toBeNull();
    expect(validateHotspot({ ssid: "TwinLink", password: "" })).toBeNull();
    const xml = buildWlanProfileXml({ ssid: "A&B", password: "p<ss>word1" });
    expect(xml).toContain("A&amp;B");
    expect(xml).toContain("p&lt;ss&gt;word1");
    expect(xml).toContain("WPA2PSK");
    expect(buildWlanProfileXml({ ssid: "Open", password: "" })).toContain("<authentication>open</authentication>");
    expect(netshAddProfileArgs("C:\\p.xml")).toEqual([
      "wlan", "add", "profile", "filename=C:\\p.xml", "user=current",
    ]);
    expect(netshConnectArgs("TwinLink")).toContain("name=TwinLink");
    expect(netshConnectSucceeded("Connection request was completed successfully.")).toBe(true);
    expect(netshConnectSucceeded("连接请求已成功完成。")).toBe(true);
    expect(netshConnectSucceeded("failed")).toBe(false);
  });
});

describe("统一发送框", () => {
  it("文案标题/副标题/框内提示为定稿", () => {
    expect(SEND_TITLE).toBe("发送到手机");
    expect(SEND_SUBTITLE).toBe("粘贴或拖入任何内容，自动送到手机");
    expect(SEND_HINT).toBe("链接会在手机浏览器打开 · 文字进剪贴板 · 图片进相册 · 二维码自动识别");
  });

  it("自动判断：链接/文字/图片/文件/APK", () => {
    expect(planSendText("https://example.com/a")).toMatchObject({ kind: "url" });
    expect(planSendText("明天下午三点开会")).toMatchObject({ kind: "text" });
    expect(planSendText("  ")).toMatchObject({ kind: "empty" });
    expect(planSendFile("a.png", "image/png").kind).toBe("image");
    expect(planSendFile("a.pdf").kind).toBe("file");
    expect(planSendFile("a.apk").kind).toBe("apk");
  });

  it("回执四态与不在线暂存队列", () => {
    expect(receiptText("opened", "链接")).toContain("已打开");
    expect(receiptText("received", "文字")).toContain("已收到");
    expect(receiptText("queued", "文件")).toContain("未连接暂存");
    expect(receiptText("failed", "文件")).toContain("没送到");
    let queue = enqueueSend([], { kind: "text", payload: "hi", label: "hi", at: 1 });
    queue = enqueueSend(queue, { kind: "url", payload: "https://x", label: "x", at: 2 });
    expect(parseSendQueue(serializeSendQueue(queue))).toEqual(queue);
    expect(parseSendQueue("坏数据")).toEqual([]);
    expect(parseSendQueue(null)).toEqual([]);
  });

  it("路由：文字有同步就能送，其余要投屏通道，否则暂存", () => {
    expect(sendRoute("text", { mirrorOn: false, syncOn: true })).toBe("send");
    expect(sendRoute("text", { mirrorOn: false, syncOn: false })).toBe("queue");
    expect(sendRoute("url", { mirrorOn: false, syncOn: true })).toBe("queue");
    expect(sendRoute("file", { mirrorOn: true, syncOn: false })).toBe("send");
  });
});

describe("按钮反馈与 Agent 文案", () => {
  it("进度百分比/标签、失败 toast 带原因与下一步", () => {
    expect(progressPercent(1, 4)).toBe(25);
    expect(progressPercent(9, 4)).toBe(100);
    expect(progressLabel("传文件", 1, 4)).toContain("1/4");
    const msg = failureToast("发送文件", new Error("手机断开"), "连上手机再发");
    expect(msg).toContain("手机断开");
    expect(msg).toContain("下一步：连上手机再发");
  });

  it("Agent 一句话为定稿，状态人话分场景", () => {
    expect(buildAgentSentence()).toBe(AGENT_SENTENCE);
    expect(AGENT_SENTENCE).toContain(
      "https://github.com/baixueliang/twinlink-skill/blob/main/skills/twinlink/SKILL.md",
    );
    expect(AGENT_SENTENCE).toContain("确认手机在线");
    expect(
      humanAgentStatus({ infoLoaded: true, infoError: false, serviceRunning: true, phoneOnline: true }),
    ).toContain("可以直接让它干活");
    expect(
      humanAgentStatus({ infoLoaded: true, infoError: false, serviceRunning: false, phoneOnline: false }),
    ).toContain("先连上手机");
    expect(
      humanAgentStatus({ infoLoaded: false, infoError: true, serviceRunning: false, phoneOnline: false }),
    ).toContain("刷新状态");
  });
});

describe("用户可配置代理", () => {
  it("默认关、局域网默认直连、校验", () => {
    expect(DEFAULT_USER_PROXY.enabled).toBe(false);
    expect(shouldBypass("192.168.1.10", DEFAULT_USER_PROXY.bypass)).toBe(true);
    expect(shouldBypass("192.168.43.1", DEFAULT_USER_PROXY.bypass)).toBe(true);
    expect(shouldBypass("example.com", DEFAULT_USER_PROXY.bypass)).toBe(false);
    expect(validateUserProxy({ ...DEFAULT_USER_PROXY, enabled: true, host: "" })).toContain("代理地址");
    expect(
      validateUserProxy({ ...DEFAULT_USER_PROXY, enabled: true, host: "127.0.0.1", port: 7897 }),
    ).toBeNull();
    expect(userProxySummary(DEFAULT_USER_PROXY)).toContain("关着");
  });

  it("绕过列表增删去重、CIDR/通配/<local> 判断", () => {
    let bypass = addBypass(DEFAULT_USER_PROXY.bypass, "*.example.com");
    bypass = addBypass(bypass, "*.EXAMPLE.com");
    expect(bypass.filter((b) => b.toLowerCase() === "*.example.com")).toHaveLength(1);
    expect(shouldBypass("a.example.com", bypass)).toBe(true);
    bypass = removeBypass(bypass, "*.example.com");
    expect(shouldBypass("a.example.com", bypass)).toBe(false);
    expect(shouldBypass("myphone", ["<local>"])).toBe(true);
    expect(shouldBypass("172.31.0.1", ["172.16.0.0/12"])).toBe(true);
    expect(shouldBypass("172.32.0.1", ["172.16.0.0/12"])).toBe(false);
  });

  it("系统代理导入解析：plain/socks/复合写法", () => {
    expect(parseSystemProxyServer("127.0.0.1:7897")).toEqual({
      type: "http", host: "127.0.0.1", port: 7897,
    });
    expect(parseSystemProxyServer("socks5://127.0.0.1:1080")?.type).toBe("socks5");
    expect(parseSystemProxyServer("http=127.0.0.1:7897;https=127.0.0.1:7897;socks=127.0.0.1:1080")).toEqual({
      type: "socks5", host: "127.0.0.1", port: 1080,
    });
    expect(parseSystemProxyServer("")).toBeNull();
    expect(normalizeUserProxy(null).enabled).toBe(false);
    expect(normalizeUserProxy({ enabled: true, type: "socks5", host: " h ", port: 1080, hasPassword: true }))
      .toMatchObject({ type: "socks5", host: "h", hasPassword: true });
  });
});

describe("暂存补发分拣（2027-01-01 真机回归）", () => {
  const item = (kind: "text" | "url" | "image" | "file") => ({
    kind, payload: "x", label: "x", at: 0,
  });
  it("同步单通道只补发文字，文件/链接留暂存不硬补发", () => {
    const { ready, waiting } = partitionSendQueue(
      [item("text"), item("file"), item("url"), item("image")],
      { mirrorOn: false, syncOn: true },
    );
    expect(ready.map((i) => i.kind)).toEqual(["text"]);
    expect(waiting.map((i) => i.kind)).toEqual(["file", "url", "image"]);
  });
  it("双通道都通全补发；都不同全留暂存", () => {
    const q = [item("text"), item("file")];
    expect(partitionSendQueue(q, { mirrorOn: true, syncOn: false }).ready).toHaveLength(2);
    expect(partitionSendQueue(q, { mirrorOn: false, syncOn: false }).waiting).toHaveLength(2);
  });
});
