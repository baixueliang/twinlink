import { describe, expect, it } from "vitest";

import { mirrorWindowLabel } from "../src/lib/bridge";
import {
  decodeMirrorWindowState,
  encodeMirrorWindowState,
  MIRROR_RAIL_WIDTH,
} from "../src/lib/controls";
import { embedParamsForQuality } from "../src/lib/mirror";
import {
  annexBToAvcc,
  buildAvcC,
  codecStringFromSps,
  devicePoint,
  displayedRect,
  embedKeyForEvent,
  extractSpsPps,
  hasIdr,
  parseEmbedMessage,
  recordElapsedText,
  splitAnnexB,
  wheelToScroll,
} from "../src/lib/mirror-embed";

const readSrc = async (rel: string): Promise<string> => {
  const { readFileSync } = await import("node:fs");
  return readFileSync(new URL(rel, import.meta.url), "utf8");
};

// 构造 Annex-B：SPS(67 64 00 28 …) + PPS(68 …) + IDR(65 …)
const annexB = (...nals: number[][]): Uint8Array => {
  const parts: number[] = [];
  for (const nal of nals) parts.push(0, 0, 0, 1, ...nal);
  return new Uint8Array(parts);
};
const SPS = [0x67, 0x64, 0x00, 0x28, 0xac, 0x2b];
const PPS = [0x68, 0xeb, 0xe3, 0xcb];
const IDR = [0x65, 0x88, 0x84];
const NON_IDR = [0x41, 0x9a, 0x22];

describe("一体窗真嵌入：帧消息解析（与 Rust mirror_embed 对齐）", () => {
  it("session/config/media/resync/ended/device/clipboard", () => {
    const session = new Uint8Array([1, 0, 0, 1, 0xce, 0, 0, 4, 0]);
    expect(parseEmbedMessage(session)).toEqual({
      kind: "session",
      width: 462,
      height: 1024,
    });
    expect(parseEmbedMessage(new Uint8Array([2, 0, 0, 0, 1, 0x67]))).toMatchObject({
      kind: "config",
    });
    const media = new Uint8Array(11);
    media[0] = 3;
    media[1] = 1;
    new DataView(media.buffer).setBigUint64(2, 123456n);
    media[10] = 0x65;
    const parsed = parseEmbedMessage(media);
    expect(parsed).toMatchObject({ kind: "media", keyFrame: true, ptsUs: 123456 });
    expect(parseEmbedMessage(new Uint8Array([4]))).toEqual({ kind: "resync" });
    const ended = new Uint8Array([5, ...new TextEncoder().encode("投屏连接已断开")]);
    expect(parseEmbedMessage(ended)).toEqual({ kind: "ended", message: "投屏连接已断开" });
    const clip = new Uint8Array([7, ...new TextEncoder().encode("你好")]);
    expect(parseEmbedMessage(clip)).toEqual({ kind: "clipboard", text: "你好" });
    const audioStatus = new Uint8Array([8, ...new TextEncoder().encode("opus")]);
    expect(parseEmbedMessage(audioStatus)).toEqual({
      kind: "audio-status",
      state: "opus",
    });
    expect(parseEmbedMessage(new Uint8Array([9, 0x4f, 0x70]))).toMatchObject({
      kind: "audio-config",
    });
    const audioMedia = new Uint8Array(10);
    audioMedia[0] = 10;
    new DataView(audioMedia.buffer).setBigUint64(1, 987654n);
    audioMedia[9] = 0xaa;
    expect(parseEmbedMessage(audioMedia)).toMatchObject({
      kind: "audio-media",
      ptsUs: 987654,
    });
  });

  it("坏消息回 null 不崩", () => {
    expect(parseEmbedMessage(new Uint8Array([]))).toBeNull();
    expect(parseEmbedMessage(new Uint8Array([99, 1, 2]))).toBeNull();
    expect(parseEmbedMessage(new Uint8Array([1, 0, 0]))).toBeNull();
    expect(parseEmbedMessage(new Uint8Array([3, 1, 0]))).toBeNull();
    expect(parseEmbedMessage(new Uint8Array([10, 1, 2]))).toBeNull();
  });
});

describe("一体窗真嵌入：H.264 Annex-B → WebCodecs AVCC", () => {
  it("切 NAL（3/4 字节起始码混排）", () => {
    const data = new Uint8Array([
      0, 0, 1, ...SPS, 0, 0, 0, 1, ...PPS, 0, 0, 1, ...IDR,
    ]);
    const nals = splitAnnexB(data);
    expect(nals.map((n) => [...n])).toEqual([SPS, PPS, IDR]);
    expect(splitAnnexB(new Uint8Array([1, 2, 3]))).toEqual([]);
  });

  it("提取 SPS/PPS、codec 串、avcC 布局", () => {
    const spsPps = extractSpsPps(annexB(SPS, PPS));
    expect(spsPps).not.toBeNull();
    expect([...spsPps!.sps]).toEqual(SPS);
    expect([...spsPps!.pps]).toEqual(PPS);
    expect(extractSpsPps(annexB(IDR))).toBeNull();
    expect(codecStringFromSps(spsPps!.sps)).toBe("avc1.640028");
    const avcC = buildAvcC(spsPps!.sps, spsPps!.pps);
    expect(avcC[0]).toBe(1);
    expect(avcC[1]).toBe(0x64);
    expect(avcC[4]).toBe(0xff);
    expect(avcC[5]).toBe(0xe1);
    expect((avcC[6]! << 8) | avcC[7]!).toBe(SPS.length);
    expect([...avcC.subarray(8, 8 + SPS.length)]).toEqual(SPS);
    const ppsAt = 8 + SPS.length;
    expect(avcC[ppsAt]).toBe(1);
    expect((avcC[ppsAt + 1]! << 8) | avcC[ppsAt + 2]!).toBe(PPS.length);
    expect([...avcC.subarray(ppsAt + 3)]).toEqual(PPS);
  });

  it("AVCC 去 SPS/PPS/AUD，长度前缀正确；IDR 识别", () => {
    const avcc = annexBToAvcc(annexB(SPS, PPS, [0x09, 0x10], IDR, NON_IDR));
    const view = new DataView(avcc.buffer);
    expect(view.getUint32(0)).toBe(IDR.length);
    expect([...avcc.subarray(4, 4 + IDR.length)]).toEqual(IDR);
    expect(view.getUint32(4 + IDR.length)).toBe(NON_IDR.length);
    expect(hasIdr(annexB(NON_IDR))).toBe(false);
    expect(hasIdr(annexB(SPS, IDR))).toBe(true);
  });
});

describe("一体窗真嵌入：坐标/滚轮/键盘映射", () => {
  it("contain 留边后映射到设备像素并钳制", () => {
    const stage = { width: 344, height: 646 };
    const session = { width: 462, height: 1024 };
    const rect = displayedRect(stage, session);
    expect(rect.height).toBeCloseTo(646);
    expect(rect.width).toBeLessThan(344);
    const center = devicePoint(stage, session, 172, 323);
    expect(center.x).toBe(231);
    expect(center.y).toBe(512);
    // 点在留边外钳到边缘
    expect(devicePoint(stage, session, -50, 9999)).toEqual({ x: 0, y: 1024 });
  });

  it("滚轮方向与归一化（浏览器 deltaY 正=向下，scrcpy 正=向上）", () => {
    expect(wheelToScroll(100, 0)).toBe(-0.25);
    expect(wheelToScroll(-100, 0)).toBe(0.25);
    expect(wheelToScroll(3, 1)).toBe(-0.25);
    expect(wheelToScroll(10000, 0)).toBe(-0.5);
    expect(wheelToScroll(0, 0)).toBe(0);
  });

  it("键盘：特殊键 keycode、可打印字符文本注入、组合键不抢", () => {
    expect(embedKeyForEvent({ key: "Enter" })).toEqual({ kind: "key", code: 66 });
    expect(embedKeyForEvent({ key: "Escape" })).toEqual({ kind: "key", code: 4 });
    expect(embedKeyForEvent({ key: "ArrowUp" })).toEqual({ kind: "key", code: 19 });
    expect(embedKeyForEvent({ key: "a" })).toEqual({ kind: "text", text: "a" });
    expect(embedKeyForEvent({ key: "你" })).toEqual({ kind: "text", text: "你" });
    expect(embedKeyForEvent({ key: "v", ctrlKey: true })).toBeNull();
    expect(embedKeyForEvent({ key: "Shift" })).toBeNull();
  });

  it("录屏时长文案", () => {
    expect(recordElapsedText(1000, 1000)).toBe("00:00");
    expect(recordElapsedText(0, 65_000)).toBe("01:05");
  });
});

describe("一体窗真嵌入：状态/参数/窗口 label", () => {
  it("嵌入参数随状态往返，旧状态不增字段", () => {
    const state = {
      serial: "192.168.1.10:40001",
      name: "vivo Y500",
      quality: "流畅",
      recording: false,
      current: true,
      devices: [{ serial: "192.168.1.10:40001", name: "vivo Y500" }],
      embedded: true,
      adbPath: "C:\\tools\\adb.exe",
      maxSize: 1024,
      bitRate: 2_000_000,
      maxFps: 30,
      stayAwake: true,
      screenOff: false,
      clipboardSync: true,
      sessionNonce: 3,
    };
    expect(decodeMirrorWindowState(encodeMirrorWindowState(state))).toEqual(state);
    const { embedded: _embedded, ...legacy } = state;
    const decoded = decodeMirrorWindowState(encodeMirrorWindowState(legacy));
    expect(decoded).not.toHaveProperty("embedded");
  });

  it("画质档嵌入参数与原生同档", () => {
    expect(embedParamsForQuality("流畅")).toEqual({
      maxSize: 1024,
      bitRate: 2_000_000,
      maxFps: 30,
    });
    expect(embedParamsForQuality("清晰").bitRate).toBe(16_000_000);
    expect(MIRROR_RAIL_WIDTH).toBe(36);
  });

  it("窗口 label 稳定且只含安全字符", () => {
    const label = mirrorWindowLabel("192.168.1.10:40001");
    expect(label).toMatch(/^mirror-[0-9a-f]+$/);
    expect(mirrorWindowLabel("192.168.1.10:40001")).toBe(label);
    expect(mirrorWindowLabel("192.168.1.11:40001")).not.toBe(label);
  });
});

describe("一体窗真嵌入：源码结构（防回退分离窗）", () => {
  it("一体窗内解码上 canvas、注入与截图录屏都在窗内", async () => {
    const win = await readSrc("../src/mirror-window.ts");
    expect(win).toContain("VideoDecoder");
    expect(win).toContain("mirror-canvas");
    expect(win).toContain("startEmbeddedMirror");
    expect(win).toContain("embedTouch");
    expect(win).toContain("embedScroll");
    expect(win).toContain("captureStream");
    expect(win).toContain("saveMirrorCapture");
    expect(win).not.toContain("手机画面在投屏窗口显示");
  });

  it("主窗口自建走嵌入、原生纯 scrcpy 不加控件", async () => {
    const app = await readSrc("../src/app.ts");
    expect(app).toContain("isEmbeddedMode()");
    expect(app).toContain("startEmbeddedFor");
    expect(app).toContain("embeddedRunningSerials");
    expect(app).toContain('state.settings.mirror.windowMode === "native"');
    const bridge = await readSrc("../src/lib/bridge.ts");
    expect(bridge).toContain("mirror_embed_start");
    expect(bridge).toContain("Channel<ArrayBuffer>");
  });

  it("Rust 后端协议与随包版本钉死", async () => {
    const rust = await readSrc("../src-tauri/src/mirror_embed.rs");
    expect(rust).toContain('SCRCPY_SERVER_VERSION: &str = "5.1"');
    expect(rust).toContain("localabstract:scrcpy_");
    expect(rust).toContain("tunnel_forward=true");
    expect(rust).toContain("InvokeResponseBody::Raw");
    const fetchTools = await readSrc("../scripts/fetch-tools.ps1");
    expect(fetchTools).toContain('$ScrcpyVersion = "5.1"');
    const capability = await readSrc("../src-tauri/capabilities/mirror.json");
    expect(capability).toContain('"mirror-*"');
  });
});
