/**
 * 自建投屏音频纯逻辑单测：codec id、OpusHead、AudioDecoder 配置、
 * 低延迟排程决策、raw PCM 转换。播放器本体依赖 WebAudio/WebCodecs，
 * 真机验收覆盖（单测环境无 AudioContext）。
 */
import { describe, expect, it } from "vitest";

import {
  audioDecoderConfig,
  audioScheduleDecision,
  parseAudioCodecId,
  parseOpusHead,
  pcm16leToChannels,
} from "../src/lib/mirror-audio";

function opusHead(channels = 2, sampleRate = 48_000): Uint8Array {
  const head = new Uint8Array(19);
  head.set(new TextEncoder().encode("OpusHead"), 0);
  head[8] = 1; // version
  head[9] = channels;
  const view = new DataView(head.buffer);
  view.setUint16(10, 312, true); // pre-skip
  view.setUint32(12, sampleRate, true);
  return head;
}

describe("audio codec id", () => {
  it("禁用/失败/编码/未知", () => {
    expect(parseAudioCodecId(0)).toEqual({ status: "disabled" });
    expect(parseAudioCodecId(1)).toEqual({ status: "error" });
    expect(parseAudioCodecId(0x6f707573)).toEqual({ codec: "opus" });
    expect(parseAudioCodecId(0x00616163)).toEqual({ codec: "aac" });
    expect(parseAudioCodecId(0x00726177)).toEqual({ codec: "raw" });
    expect(parseAudioCodecId(0xdeadbeef)).toBeNull();
  });
});

describe("OpusHead 与解码器配置", () => {
  it("解析声道/采样率，坏头返回 null", () => {
    expect(parseOpusHead(opusHead())).toEqual({ channels: 2, sampleRate: 48_000 });
    expect(parseOpusHead(new Uint8Array(19))).toBeNull();
    expect(parseOpusHead(opusHead(0))).toBeNull();
  });

  it("opus 带/不带 description 两档配置", () => {
    const head = opusHead();
    const withDesc = audioDecoderConfig("opus", head);
    expect(withDesc).toMatchObject({
      codec: "opus",
      sampleRate: 48_000,
      numberOfChannels: 2,
    });
    expect(withDesc?.description).toBe(head);
    const noDesc = audioDecoderConfig("opus", head, { withDescription: false });
    expect(noDesc?.description).toBeUndefined();
    // 没收到 config 也能先配（48k 立体声口径）
    expect(audioDecoderConfig("opus", null)).toMatchObject({ codec: "opus" });
  });

  it("aac 必须带 AudioSpecificConfig，raw 不走解码器", () => {
    const asc = new Uint8Array([0x11, 0x90]);
    expect(audioDecoderConfig("aac", asc)).toMatchObject({
      codec: "mp4a.40.2",
      description: asc,
    });
    expect(audioDecoderConfig("aac", null)).toBeNull();
    expect(audioDecoderConfig("raw", null)).toBeNull();
  });
});

describe("低延迟排程决策", () => {
  it("首次/落后从 now+60ms 起播并紧接排程", () => {
    const first = audioScheduleDecision(0, 10, 0.02);
    expect(first.startAt).toBeCloseTo(10.06);
    expect(first.nextTime).toBeCloseTo(10.08);
    const next = audioScheduleDecision(first.nextTime, 10.01, 0.02);
    expect(next.startAt).toBeCloseTo(10.08);
    expect(next.nextTime).toBeCloseTo(10.1);
  });

  it("积压超 600ms 丢包并拉回排程点", () => {
    const dropped = audioScheduleDecision(11, 10, 0.02);
    expect(dropped.startAt).toBeNull();
    expect(dropped.nextTime).toBeCloseTo(10.06);
    // 恰好 600ms 不丢
    expect(audioScheduleDecision(10.6, 10, 0.02).startAt).toBeCloseTo(10.6);
  });
});

describe("raw PCM s16le 转换", () => {
  it("交织立体声拆声道并归一化", () => {
    const payload = new Uint8Array(8);
    const view = new DataView(payload.buffer);
    view.setInt16(0, 32767, true); // L 帧0
    view.setInt16(2, -32768, true); // R 帧0
    view.setInt16(4, 0, true);
    view.setInt16(6, 16384, true);
    const [left, right] = pcm16leToChannels(payload);
    expect(left).toHaveLength(2);
    expect(left![0]).toBeCloseTo(32767 / 32768);
    expect(right![0]).toBe(-1);
    expect(left![1]).toBe(0);
    expect(right![1]).toBe(0.5);
    // 不完整尾帧丢弃
    expect(pcm16leToChannels(new Uint8Array(5))[0]).toHaveLength(1);
  });
});
