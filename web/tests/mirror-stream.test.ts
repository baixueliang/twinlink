/**
 * 自建一体投屏前端纯逻辑单测：WS 帧头、Annex-B→AVCC/avcC、
 * 坐标映射、滚轮归一化、键盘映射。
 */
import { describe, expect, it } from "vitest";

import {
  annexBToAvcc,
  buildAvcCDescription,
  codecStringFromSps,
  devicePoint,
  displayedRect,
  extractSpsPps,
  isInjectableText,
  MIRROR_FRAME_AUDIO,
  MIRROR_FRAME_AUDIO_CONFIG,
  MIRROR_FRAME_CONFIG,
  MIRROR_FRAME_KEYFRAME,
  MIRROR_SPECIAL_KEYS,
  mirrorScrollValue,
  parseMirrorFrame,
  splitAnnexBNals,
} from "../src/lib/mirror-stream";

const bytes = (...values: number[]): Uint8Array => new Uint8Array(values);
// SPS: nal header 0x67 + profile 0x64 constraint 0x00 level 0x28 + 载荷
const SPS = bytes(0x67, 0x64, 0x00, 0x28, 0xac, 0xd9);
const PPS = bytes(0x68, 0xeb, 0xef, 0x20);
const IDR = bytes(0x65, 0x88, 0x84, 0x00);
const SLICE = bytes(0x41, 0x9a, 0x22);

function annexB(...nals: Uint8Array[]): Uint8Array {
  const parts: number[] = [];
  for (const nal of nals) parts.push(0, 0, 0, 1, ...nal);
  return new Uint8Array(parts);
}

describe("服务端帧头解析", () => {
  it("kind + pts 微秒 + 载荷", () => {
    const data = new ArrayBuffer(9 + 4);
    const view = new DataView(data);
    view.setUint8(0, MIRROR_FRAME_KEYFRAME);
    view.setBigUint64(1, 1_234_567n, false);
    new Uint8Array(data, 9).set([0, 0, 0, 1]);
    const frame = parseMirrorFrame(data);
    expect(frame?.kind).toBe(MIRROR_FRAME_KEYFRAME);
    expect(frame?.ptsMicros).toBe(1_234_567);
    expect([...(frame?.payload ?? [])]).toEqual([0, 0, 0, 1]);
  });

  it("坏帧返回 null", () => {
    expect(parseMirrorFrame(new ArrayBuffer(4))).toBeNull();
    const bad = new ArrayBuffer(10);
    new DataView(bad).setUint8(0, 99);
    expect(parseMirrorFrame(bad)).toBeNull();
    const config = new ArrayBuffer(9);
    new DataView(config).setUint8(0, MIRROR_FRAME_CONFIG);
    expect(parseMirrorFrame(config)?.kind).toBe(MIRROR_FRAME_CONFIG);
    for (const kind of [MIRROR_FRAME_AUDIO_CONFIG, MIRROR_FRAME_AUDIO]) {
      const audio = new ArrayBuffer(9 + 2);
      const view = new DataView(audio);
      view.setUint8(0, kind);
      view.setBigUint64(1, 42n, false);
      expect(parseMirrorFrame(audio)?.kind).toBe(kind);
      expect(parseMirrorFrame(audio)?.ptsMicros).toBe(42);
    }
  });
});

describe("Annex-B / AVCC / avcC", () => {
  it("切 NAL 兼容 3/4 字节起始码", () => {
    const data = new Uint8Array([0, 0, 1, ...SPS, 0, 0, 0, 1, ...PPS]);
    const nals = splitAnnexBNals(data);
    expect(nals).toHaveLength(2);
    expect([...nals[0]!]).toEqual([...SPS]);
    expect([...nals[1]!]).toEqual([...PPS]);
  });

  it("提取 SPS/PPS 与 codec 串", () => {
    const pair = extractSpsPps(annexB(SPS, PPS));
    expect(pair).not.toBeNull();
    expect(codecStringFromSps(pair!.sps)).toBe("avc1.640028");
    expect(extractSpsPps(annexB(IDR))).toBeNull();
  });

  it("avcC 描述布局", () => {
    const desc = buildAvcCDescription(SPS, PPS);
    expect(desc[0]).toBe(1);
    expect([desc[1], desc[2], desc[3]]).toEqual([0x64, 0x00, 0x28]);
    expect(desc[4]).toBe(0xff);
    expect(desc[5]).toBe(0xe1);
    expect((desc[6]! << 8) | desc[7]!).toBe(SPS.length);
    expect([...desc.subarray(8, 8 + SPS.length)]).toEqual([...SPS]);
    const ppsAt = 8 + SPS.length;
    expect(desc[ppsAt]).toBe(1);
    expect((desc[ppsAt + 1]! << 8) | desc[ppsAt + 2]!).toBe(PPS.length);
    expect([...desc.subarray(ppsAt + 3)]).toEqual([...PPS]);
  });

  it("媒体帧转 AVCC 并剥 SPS/PPS/AUD/SEI", () => {
    const aud = bytes(0x09, 0x10);
    const sei = bytes(0x06, 0x05, 0xff);
    const avcc = annexBToAvcc(annexB(aud, SPS, PPS, sei, IDR));
    const view = new DataView(avcc.buffer, avcc.byteOffset, avcc.byteLength);
    expect(view.getUint32(0, false)).toBe(IDR.length);
    expect([...avcc.subarray(4)]).toEqual([...IDR]);
    const delta = annexBToAvcc(annexB(SLICE));
    expect([...delta.subarray(4)]).toEqual([...SLICE]);
  });
});

describe("坐标映射", () => {
  it("contain 显示矩形居中留边", () => {
    // 容器 400x400，画面 1080x2400（竖屏）：高撑满，宽 180 居中
    expect(displayedRect(400, 400, 1080, 2400)).toEqual({
      x: 110,
      y: 0,
      width: 180,
      height: 400,
    });
  });

  it("指针映射到设备像素并钳边", () => {
    const container = { left: 100, top: 50, width: 400, height: 400 };
    // 显示矩形左上角 (210,50) -> 设备 (0,0)；中心 -> 设备中心
    expect(devicePoint(210, 50, container, 1080, 2400)).toEqual({ x: 0, y: 0 });
    expect(devicePoint(300, 250, container, 1080, 2400)).toEqual({ x: 540, y: 1200 });
    // 点到留边外钳到边缘
    expect(devicePoint(100, 50, container, 1080, 2400).x).toBe(0);
    expect(devicePoint(500, 450, container, 1080, 2400)).toEqual({ x: 1079, y: 2399 });
  });
});

describe("滚轮与键盘", () => {
  it("滚轮符号取反、触控板钳 ±0.25、格/页分档", () => {
    // 浏览器向下滚 deltaY>0 -> scrcpy vscroll 负（向下看内容）
    expect(mirrorScrollValue(160, 0)).toBe(-0.25);
    expect(mirrorScrollValue(-16, 0)).toBeCloseTo(0.1);
    expect(mirrorScrollValue(3, 1)).toBeCloseTo(-0.25);
    expect(mirrorScrollValue(1, 1)).toBeCloseTo(-0.1);
    expect(mirrorScrollValue(-1, 2)).toBe(0.25);
  });

  it("特殊键表与可注入文本", () => {
    expect(MIRROR_SPECIAL_KEYS.Enter).toBe(66);
    expect(MIRROR_SPECIAL_KEYS.Escape).toBe(4);
    expect(MIRROR_SPECIAL_KEYS.Backspace).toBe(67);
    expect(MIRROR_SPECIAL_KEYS.ArrowUp).toBe(19);
    expect(isInjectableText("a")).toBe(true);
    expect(isInjectableText("中")).toBe(true);
    expect(isInjectableText(" ")).toBe(true);
    expect(isInjectableText("Enter")).toBe(false);
    expect(isInjectableText("\u0001")).toBe(false);
  });
});
