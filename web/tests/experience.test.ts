import { describe, expect, it } from "vitest";
import { controlForKey, isEditableTarget, MIRROR_CONTROLS } from "../src/lib/controls";
import {
  formatLatency,
  MAX_DEVICES,
  pickActiveDevice,
  connectAttemptOnCooldown,
  pairingExpiredSuspected,
  PAIRING_EXPIRED_HINT,
  reconnectCandidates,
  reconnectDelayMs,
  upsertPairedDevice,
  type PairedDevice,
} from "../src/lib/devices";
import {
  buildConnectRequest,
  dedupeDiscovered,
  parseConnectResponse,
  parsePhoneHost,
  validatePhoneHost,
} from "../src/lib/discovery";
import {
  classifyPasteText,
  decodeQrImage,
  extractUrl,
  isImageFile,
  pastedImageName,
  planDecodedQr,
} from "../src/lib/paste";
import { crc32, encodePngRgba } from "../src/lib/png";
import { parseSettings } from "../src/lib/settings";
import {
  decideNotification,
  DEFAULT_SYNC_SETTINGS,
  extractVerificationCode,
  normalizeSyncSettings,
  parseImportantApps,
  scrcpyClipboardAutosync,
  syncFromLegacyClipboard,
} from "../src/lib/sync";
import { nextToastExpiryIn, toastReducer } from "../src/lib/toast";
import type { DeviceInfo } from "../src/lib/types";

describe("同步设置协议", () => {
  it("默认全开 mode=all，坏数据回退默认", () => {
    expect(normalizeSyncSettings(null)).toEqual(DEFAULT_SYNC_SETTINGS);
    expect(normalizeSyncSettings({ notificationMode: "bogus" }).notificationMode).toBe("all");
    expect(normalizeSyncSettings({ clipboardDesktopToPhone: false }).clipboardDesktopToPhone).toBe(false);
    expect(normalizeSyncSettings({ clipboardPhoneToDesktop: "yes" }).clipboardPhoneToDesktop).toBe(true);
  });
  it("importantApps 去重去空", () => {
    expect(normalizeSyncSettings({ importantApps: ["微信", " 微信 ", ""] }).importantApps).toEqual(["微信"]);
    expect(parseImportantApps("微信, com.tencent.mm、银行\n邮件")).toEqual([
      "微信",
      "com.tencent.mm",
      "银行",
      "邮件",
    ]);
  });
  it("旧单开关迁移：关=双向关", () => {
    const s = syncFromLegacyClipboard(false);
    expect(s.clipboardDesktopToPhone).toBe(false);
    expect(s.clipboardPhoneToDesktop).toBe(false);
    expect(s.notificationSync).toBe(true);
    const migrated = parseSettings(JSON.stringify({ mirror: { clipboardSync: false } }));
    expect(migrated.sync.clipboardDesktopToPhone).toBe(false);
    expect(migrated.onboarded).toBe(false);
    expect(migrated.pairedDevices).toEqual([]);
  });
  it("scrcpy autosync 只在双向都开时启用", () => {
    expect(scrcpyClipboardAutosync(DEFAULT_SYNC_SETTINGS)).toBe(true);
    expect(
      scrcpyClipboardAutosync({ ...DEFAULT_SYNC_SETTINGS, clipboardPhoneToDesktop: false }),
    ).toBe(false);
  });
});

describe("通知过滤", () => {
  const code = { app: "短信", title: "验证码", text: "您的验证码是 123456，5 分钟内有效" };
  const chat = { app: "微信", title: "张三", text: "晚上吃饭吗" };
  it("提取验证码", () => {
    expect(extractVerificationCode(code.text)).toBe("123456");
    expect(extractVerificationCode("【银行】动态码 8899 请勿泄露")).toBe("8899");
    expect(extractVerificationCode("订单号 20261231 已发货")).toBeNull();
  });
  it("总开关关一律不弹", () => {
    const s = { ...DEFAULT_SYNC_SETTINGS, notificationSync: false };
    expect(decideNotification(code, s).show).toBe(false);
  });
  it("code 模式只弹验证码并带码", () => {
    const s = { ...DEFAULT_SYNC_SETTINGS, notificationMode: "code" as const };
    expect(decideNotification(code, s)).toMatchObject({ show: true, code: "123456" });
    expect(decideNotification(chat, s).show).toBe(false);
  });
  it("important 模式按名单（大小写不敏感）", () => {
    const s = {
      ...DEFAULT_SYNC_SETTINGS,
      notificationMode: "important" as const,
      importantApps: ["com.tencent.mm", "银行"],
    };
    expect(decideNotification({ app: "com.tencent.mm", title: "", text: "hi" }, s).show).toBe(true);
    expect(decideNotification(chat, s).show).toBe(false);
  });
});

describe("多设备上限与切换", () => {
  const dev = (id: string): PairedDevice => ({
    id,
    name: id,
    serial: id,
    host: "",
    port: 49322,
    token: "",
    lastSeen: 1,
  });
  it("上限 4 台，第 5 台新设备被拒，更新已有不拒", () => {
    let devices: PairedDevice[] = [];
    for (let i = 0; i < MAX_DEVICES; i++) {
      devices = upsertPairedDevice(devices, dev(`d${i}`)).devices;
    }
    expect(devices).toHaveLength(4);
    const rejected = upsertPairedDevice(devices, dev("d4"));
    expect(rejected.rejected).toBe(true);
    expect(rejected.devices).toHaveLength(4);
    const updated = upsertPairedDevice(devices, { ...dev("d0"), token: "tok", host: "192.168.1.9" });
    expect(updated.rejected).toBe(false);
    expect(updated.devices[0]?.token).toBe("tok");
  });
  it("同 host 视为同一台合并（adb 记录 + 伴侣配对）", () => {
    const first = upsertPairedDevice([], { ...dev("192.168.1.10:37123"), host: "192.168.1.10" });
    const merged = upsertPairedDevice(first.devices, {
      ...dev("192.168.1.10"),
      serial: "",
      host: "192.168.1.10",
      token: "tok",
    });
    expect(merged.devices).toHaveLength(1);
    expect(merged.devices[0]?.serial).toBe("192.168.1.10:37123");
    expect(merged.devices[0]?.token).toBe("tok");
  });
  it("活动设备选择与重连退避/延迟格式", () => {
    const mk = (serial: string): DeviceInfo => ({
      serial,
      model: serial,
      connType: "Wi-Fi",
      battery: null,
      storageUsedGB: null,
      storageTotalGB: null,
    });
    expect(pickActiveDevice([mk("a"), mk("b")], "b")?.serial).toBe("b");
    expect(pickActiveDevice([mk("a")], "gone")?.serial).toBe("a");
    expect(pickActiveDevice([], "a")).toBeNull();
    expect(reconnectDelayMs(1)).toBe(5000);
    expect(reconnectDelayMs(2)).toBe(10000);
    expect(reconnectDelayMs(3)).toBe(20000);
    expect(reconnectDelayMs(4)).toBe(30000);
    expect(reconnectDelayMs(5)).toBe(60000);
    expect(reconnectDelayMs(6)).toBe(120000);
    expect(reconnectDelayMs(99)).toBe(120000);
    // 自动重连候选：mDNS 当前地址优先；同 host 历史旧端口必失效不再白试
    // （2027-01-01 真机：旧端口每轮各拒一次刷日志），异 host 历史仍兜底
    expect(
      reconnectCandidates(
        ["192.168.1.115:40553"],
        ["192.168.1.115:38183", "192.168.1.120:38183"],
      ),
    ).toEqual(["192.168.1.115:40553", "192.168.1.120:38183"]);
    expect(reconnectCandidates([], ["192.168.1.115:38183"])).toEqual([
      "192.168.1.115:38183",
    ]);
    expect(
      reconnectCandidates(["192.168.1.115:40553", "192.168.1.115:40553"], [
        "192.168.1.115:40553",
        "adb-x._adb-tls-connect._tcp",
        "R5CX123",
      ]),
    ).toEqual(["192.168.1.115:40553"]);
    expect(
      reconnectCandidates(
        ["192.168.1.115:40553"],
        ["192.168.1.115:38183"],
        new Set(["192.168.1.115:40553"]),
      ),
    ).toEqual(["192.168.1.115:38183"]);
    expect(reconnectCandidates([], [])).toEqual([]);
    // 配对失效判定与文案
    expect(pairingExpiredSuspected(true, 3)).toBe(true);
    expect(pairingExpiredSuspected(true, 2)).toBe(false);
    expect(pairingExpiredSuspected(false, 9)).toBe(false);
    // 与 Mac 一致：网络类失败不误诊配对失效
    expect(pairingExpiredSuspected(true, 3, "Connection refused")).toBe(false);
    expect(pairingExpiredSuspected(true, 3, "No route to host")).toBe(false);
    expect(pairingExpiredSuspected(true, 3, "failed to authenticate")).toBe(true);
    // Windows 中文系统拒绝原文（无英文标记）也不误诊
    expect(
      pairingExpiredSuspected(
        true,
        3,
        "cannot connect: 由于目标计算机积极拒绝，无法连接。 (10061)",
      ),
    ).toBe(false);
    expect(PAIRING_EXPIRED_HINT).toContain("配对已失效");
    expect(PAIRING_EXPIRED_HINT).toContain("之后免扫");
    // 冷却：内不重复、过后可重试
    expect(connectAttemptOnCooldown(1000, 5000)).toBe(true);
    expect(connectAttemptOnCooldown(1000, 14000)).toBe(false);
    expect(connectAttemptOnCooldown(undefined, 5000)).toBe(false);
    expect(formatLatency(null)).toBe("—");
    expect(formatLatency(0.4)).toBe("<1ms");
    expect(formatLatency(12.6)).toBe("13ms");
  });
});

describe("Toast 状态机", () => {
  it("最多 3 条，同文案去重刷新，过期清理", () => {
    let s = toastReducer([], { type: "PUSH", message: "a", now: 0 });
    s = toastReducer(s, { type: "PUSH", message: "b", now: 0 });
    s = toastReducer(s, { type: "PUSH", message: "c", now: 0 });
    s = toastReducer(s, { type: "PUSH", message: "d", kind: "error", now: 0 });
    expect(s.map((t) => t.message)).toEqual(["b", "c", "d"]);
    const again = toastReducer(s, { type: "PUSH", message: "d", kind: "error", now: 1000 });
    expect(again).toHaveLength(3);
    expect(again[2]?.expiresAt).toBe(1000 + 4500);
    expect(toastReducer(again, { type: "EXPIRE", now: 100000 })).toEqual([]);
  });
  it("sticky 不过期，dismiss 可关，nextToastExpiryIn", () => {
    let s = toastReducer([], { type: "PUSH", message: "等确认", now: 0, sticky: true });
    s = toastReducer(s, { type: "PUSH", message: "好", kind: "success", now: 0 });
    expect(nextToastExpiryIn(s, 0)).toBe(2600);
    s = toastReducer(s, { type: "EXPIRE", now: 999999 });
    expect(s.map((t) => t.message)).toEqual(["等确认"]);
    s = toastReducer(s, { type: "DISMISS", id: s[0]!.id });
    expect(s).toEqual([]);
    expect(nextToastExpiryIn(s, 0)).toBeNull();
  });
});

describe("粘贴二维码/链接解析", () => {
  it("链接提取与分类", () => {
    expect(extractUrl("看这个 https://example.com/a?b=1。")).toBe("https://example.com/a?b=1");
    expect(classifyPasteText("https://example.com/x").kind).toBe("url");
    expect(classifyPasteText("这是一段很长的说明文字，里面顺带提到了 https://example.com 这个网站而已").kind).toBe("text");
    expect(classifyPasteText("  ").kind).toBe("empty");
  });
  it("图片判定与落盘名", () => {
    expect(isImageFile("a.png", "")).toBe(true);
    expect(isImageFile("a", "image/jpeg")).toBe(true);
    expect(isImageFile("a.txt", "text/plain")).toBe(false);
    expect(pastedImageName(new Date(2026, 11, 31, 8, 30, 0), "image/jpeg")).toBe(
      "粘贴二维码-20261231-083000.jpg",
    );
  });
  it("解码结果处置与不支持时返回 null", async () => {
    expect(planDecodedQr("https://example.com/pay")).toEqual({
      action: "open-url",
      url: "https://example.com/pay",
    });
    expect(planDecodedQr("WIFI:T:WPA;S:home;P:secret;;").action).toBe("send-text");
    expect(await decodeQrImage(new Blob(["x"]), {})).toBeNull();
    class FakeDetector {
      async detect() {
        return [{ rawValue: "https://example.com/qr" }];
      }
    }
    expect(await decodeQrImage(new Blob(["x"]), { BarcodeDetector: FakeDetector })).toBe(
      "https://example.com/qr",
    );
  });
});

describe("自动发现与 connect-request", () => {
  it("payload 与响应解析 200/403/408", () => {
    expect(buildConnectRequest(" 我的电脑 ", "192.168.1.5", 49321)).toEqual({
      desktopName: "我的电脑",
      desktopHost: "192.168.1.5",
      desktopPort: 49321,
    });
    expect(parseConnectResponse(200, { token: "t", phoneName: "Pixel", phonePort: 49322 })).toEqual({
      ok: true,
      token: "t",
      phoneName: "Pixel",
      phonePort: 49322,
      deviceId: "",
    });
    expect(parseConnectResponse(200, {})).toMatchObject({ ok: false });
    expect(parseConnectResponse(403, {})).toMatchObject({ ok: false, status: 403 });
    expect(parseConnectResponse(408, {}).ok).toBe(false);
    expect(parseConnectResponse(0, {}).ok).toBe(false);
  });
  it("手动 IP 校验与解析", () => {
    expect(validatePhoneHost("192.168.1.10")).toBeNull();
    expect(validatePhoneHost("192.168.1.10:49322")).toBeNull();
    expect(validatePhoneHost("999.1.1.1")).not.toBeNull();
    expect(validatePhoneHost("")).not.toBeNull();
    expect(parsePhoneHost("192.168.1.10")).toEqual({ host: "192.168.1.10", port: 49322 });
    expect(parsePhoneHost("192.168.1.10:5000")).toEqual({ host: "192.168.1.10", port: 5000 });
  });
  it("发现列表去重", () => {
    const phones = dedupeDiscovered([
      { name: "", host: "192.168.1.10", port: 49322 },
      { name: "Pixel", host: "192.168.1.10", port: 49322 },
      { name: "Galaxy", host: "192.168.1.11", port: 49322 },
    ]);
    expect(phones).toHaveLength(2);
    expect(phones.find((p) => p.host === "192.168.1.10")?.name).toBe("Pixel");
  });
});

describe("投屏控制条快捷键", () => {
  it("按键映射，组合键与输入中不触发", () => {
    expect(controlForKey({ key: "Escape" }, false)?.id).toBe("back");
    expect(controlForKey({ key: "H" }, false)?.id).toBe("home");
    expect(controlForKey({ key: "ArrowUp" }, false)?.id).toBe("volume-up");
    expect(controlForKey({ key: "s", ctrlKey: true }, false)).toBeNull();
    expect(controlForKey({ key: "h" }, true)).toBeNull();
    // 第四批一体控制条：10 个控件一条装下（详见 fourth-batch.test.ts）
    expect(MIRROR_CONTROLS.map((c) => c.label)).toEqual([
      "返回",
      "主页",
      "多任务",
      "音量+",
      "音量−",
      "电源",
      "截图",
      "录屏",
      "全屏",
      "粘贴",
    ]);
  });
  it("可编辑目标判定", () => {
    expect(isEditableTarget({ tagName: "INPUT" })).toBe(true);
    expect(isEditableTarget({ tagName: "DIV", isContentEditable: true })).toBe(true);
    expect(isEditableTarget({ tagName: "BODY" })).toBe(false);
    expect(isEditableTarget(null)).toBe(false);
  });
});

describe("PNG 编码（Windows 剪贴板图片）", () => {
  it("RGBA -> 合法 PNG 头与 IHDR", () => {
    const png = encodePngRgba(new Uint8Array([255, 0, 0, 255]), 1, 1);
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(String.fromCharCode(...png.subarray(12, 16))).toBe("IHDR");
    expect(crc32(new Uint8Array([1, 2, 3]))).toBeGreaterThan(0);
    expect(() => encodePngRgba(new Uint8Array(2), 4, 4)).toThrow();
  });
});

import {
  buildPairingQrPayload,
  isLanAddress,
  pairingQrText,
  verifyPairingAttempt,
} from "../src/lib/pairing";

describe("电脑端配对二维码", () => {
  it("二维码 JSON 格式定死", () => {
    const payload = buildPairingQrPayload({ name: "我的电脑", host: "192.168.1.5", code: "123456" });
    expect(payload).toEqual({
      app: "twinlink",
      v: 1,
      role: "desktop",
      name: "我的电脑",
      host: "192.168.1.5",
      port: 49321,
      code: "123456",
    });
    expect(JSON.parse(pairingQrText(payload))).toEqual(payload);
  });
  it("仅局域网判定", () => {
    expect(isLanAddress("192.168.1.10")).toBe(true);
    expect(isLanAddress("10.0.0.5")).toBe(true);
    expect(isLanAddress("172.16.0.9")).toBe(true);
    expect(isLanAddress("::ffff:192.168.1.10")).toBe(true);
    expect(isLanAddress("8.8.8.8")).toBe(false);
    expect(isLanAddress("172.32.0.1")).toBe(false);
    expect(isLanAddress("evil")).toBe(false);
  });
  it("校验状态机：成功一次性/过期/失败5次作废/非局域网与满员403", () => {
    const state = { code: "123456", expiresAt: 1000, attempts: 0, used: false };
    const ok = verifyPairingAttempt(state, { code: "123456", remoteIp: "192.168.1.10", pairedCount: 0, now: 500 });
    expect(ok.verdict.ok).toBe(true);
    expect(
      verifyPairingAttempt(ok.state, { code: "123456", remoteIp: "192.168.1.10", pairedCount: 1, now: 500 })
        .verdict,
    ).toMatchObject({ ok: false, status: 401 });
    expect(
      verifyPairingAttempt(state, { code: "123456", remoteIp: "192.168.1.10", pairedCount: 0, now: 2000 })
        .verdict,
    ).toMatchObject({ ok: false, status: 401 });
    expect(
      verifyPairingAttempt(state, { code: "123456", remoteIp: "8.8.8.8", pairedCount: 0, now: 500 }).verdict,
    ).toMatchObject({ ok: false, status: 403 });
    expect(
      verifyPairingAttempt(state, { code: "123456", remoteIp: "192.168.1.10", pairedCount: 4, now: 500 })
        .verdict,
    ).toMatchObject({ ok: false, status: 403 });
    let cur: typeof state | null = state;
    for (let i = 0; i < 5; i++) {
      const r = verifyPairingAttempt(cur, { code: "000000", remoteIp: "192.168.1.10", pairedCount: 0, now: 500 });
      expect(r.verdict).toMatchObject({ ok: false, status: 401 });
      cur = r.state;
    }
    expect(
      verifyPairingAttempt(cur, { code: "123456", remoteIp: "192.168.1.10", pairedCount: 0, now: 500 }).verdict.ok,
    ).toBe(false);
  });
  it("verificationCodeAlways：白名单模式验证码放行开关", () => {
    const base = {
      ...DEFAULT_SYNC_SETTINGS,
      notificationMode: "important" as const,
      importantApps: ["银行"],
    };
    const sms = { app: "短信", title: "验证码", text: "您的验证码是 123456" };
    expect(normalizeSyncSettings({}).verificationCodeAlways).toBe(true);
    expect(decideNotification(sms, base)).toMatchObject({ show: true, code: "123456" });
    expect(decideNotification(sms, { ...base, verificationCodeAlways: false }).show).toBe(false);
  });
});
