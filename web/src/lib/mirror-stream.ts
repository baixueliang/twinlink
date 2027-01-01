/**
 * 自建一体投屏前端纯逻辑：服务端 WS 帧头解析、H.264 Annex-B →
 * AVCC + avcC 描述（WebCodecs VideoDecoder 配置）、画面坐标映射、
 * 滚轮归一化、键盘 → Android keycode。播放器本体在 mirror-player.ts。
 */

/** 服务端二进制帧 kind（与 server/mirror-stream.mjs 同口径）。 */
export const MIRROR_FRAME_CONFIG = 1;
export const MIRROR_FRAME_KEYFRAME = 2;
export const MIRROR_FRAME_DELTA = 3;
export const MIRROR_FRAME_AUDIO_CONFIG = 4;
export const MIRROR_FRAME_AUDIO = 5;

export interface MirrorFrame {
  kind: number;
  /** PTS（微秒），直接作 EncodedVideoChunk.timestamp */
  ptsMicros: number;
  payload: Uint8Array;
}

/** 解析服务端一帧：u8 kind + u64 pts 微秒 + Annex-B 载荷。坏帧返回 null。 */
export function parseMirrorFrame(data: ArrayBuffer): MirrorFrame | null {
  if (data.byteLength < 9) return null;
  const view = new DataView(data);
  const kind = view.getUint8(0);
  if (kind !== MIRROR_FRAME_CONFIG && kind !== MIRROR_FRAME_KEYFRAME &&
      kind !== MIRROR_FRAME_DELTA && kind !== MIRROR_FRAME_AUDIO_CONFIG &&
      kind !== MIRROR_FRAME_AUDIO) {
    return null;
  }
  const ptsMicros = Number(view.getBigUint64(1, false));
  return { kind, ptsMicros, payload: new Uint8Array(data, 9) };
}

/** Annex-B 切 NAL 单元（去掉起始码，兼容 3/4 字节起始码）。 */
export function splitAnnexBNals(data: Uint8Array): Uint8Array[] {
  const starts: { index: number; codeLength: number }[] = [];
  for (let i = 0; i + 3 <= data.length; i += 1) {
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
      starts.push({ index: i, codeLength: 3 });
      i += 2;
    } else if (
      i + 4 <= data.length &&
      data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 0 && data[i + 3] === 1
    ) {
      starts.push({ index: i, codeLength: 4 });
      i += 3;
    }
  }
  const nals: Uint8Array[] = [];
  for (let s = 0; s < starts.length; s += 1) {
    const start = starts[s]!.index + starts[s]!.codeLength;
    const end = s + 1 < starts.length ? starts[s + 1]!.index : data.length;
    if (end > start) nals.push(data.subarray(start, end));
  }
  return nals;
}

export const nalType = (nal: Uint8Array): number => (nal[0] ?? 0) & 0x1f;

/** 从 config 包提取 SPS/PPS；缺任一返回 null。 */
export function extractSpsPps(
  data: Uint8Array,
): { sps: Uint8Array; pps: Uint8Array } | null {
  let sps: Uint8Array | null = null;
  let pps: Uint8Array | null = null;
  for (const nal of splitAnnexBNals(data)) {
    if (nalType(nal) === 7) sps = nal;
    else if (nalType(nal) === 8) pps = nal;
  }
  return sps && pps ? { sps, pps } : null;
}

/** SPS 前三字节 → WebCodecs codec 串 avc1.PPCCLL。 */
export function codecStringFromSps(sps: Uint8Array): string {
  const hex = (byte: number | undefined) =>
    (byte ?? 0).toString(16).padStart(2, "0").toUpperCase();
  return `avc1.${hex(sps[1])}${hex(sps[2])}${hex(sps[3])}`;
}

/** 拼 avcC 描述（AVCDecoderConfigurationRecord，4 字节长度前缀）。 */
export function buildAvcCDescription(sps: Uint8Array, pps: Uint8Array): Uint8Array {
  const out = new Uint8Array(11 + sps.length + pps.length);
  out[0] = 1; // configurationVersion
  out[1] = sps[1] ?? 0;
  out[2] = sps[2] ?? 0;
  out[3] = sps[3] ?? 0;
  out[4] = 0xff; // 6 位保留 + lengthSizeMinusOne=3
  out[5] = 0xe1; // 3 位保留 + numOfSequenceParameterSets=1
  out[6] = (sps.length >> 8) & 0xff;
  out[7] = sps.length & 0xff;
  out.set(sps, 8);
  const ppsCountAt = 8 + sps.length;
  out[ppsCountAt] = 1; // numOfPictureParameterSets
  out[ppsCountAt + 1] = (pps.length >> 8) & 0xff;
  out[ppsCountAt + 2] = pps.length & 0xff;
  out.set(pps, ppsCountAt + 3);
  return out;
}

/**
 * Annex-B → AVCC（4 字节长度前缀）。媒体帧里的 SPS/PPS/AUD/SEI
 * 剥掉（参数集已在 avcC 描述里，带内重复在部分解码器上会报错），
 * 只留切片 NAL（type 1/5 等）。
 */
export function annexBToAvcc(data: Uint8Array): Uint8Array {
  const nals = splitAnnexBNals(data).filter((nal) => {
    const type = nalType(nal);
    return type !== 6 && type !== 7 && type !== 8 && type !== 9;
  });
  const total = nals.reduce((sum, nal) => sum + 4 + nal.length, 0);
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  let offset = 0;
  for (const nal of nals) {
    view.setUint32(offset, nal.length, false);
    out.set(nal, offset + 4);
    offset += 4 + nal.length;
  }
  return out;
}

/* ---------------- 坐标映射 ---------------- */

export interface RectLike {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** 画面在容器内 object-fit: contain 的实际显示矩形（相对容器左上角）。 */
export function displayedRect(
  containerWidth: number,
  containerHeight: number,
  sessionWidth: number,
  sessionHeight: number,
): { x: number; y: number; width: number; height: number } {
  if (containerWidth <= 0 || containerHeight <= 0 || sessionWidth <= 0 || sessionHeight <= 0) {
    return { x: 0, y: 0, width: containerWidth, height: containerHeight };
  }
  const scale = Math.min(containerWidth / sessionWidth, containerHeight / sessionHeight);
  const width = sessionWidth * scale;
  const height = sessionHeight * scale;
  return {
    x: (containerWidth - width) / 2,
    y: (containerHeight - height) / 2,
    width,
    height,
  };
}

/** 指针位置（client 坐标）→ 设备像素坐标，钳进画面内。 */
export function devicePoint(
  clientX: number,
  clientY: number,
  container: RectLike,
  sessionWidth: number,
  sessionHeight: number,
): { x: number; y: number } {
  const rect = displayedRect(container.width, container.height, sessionWidth, sessionHeight);
  const fx = Math.min(Math.max((clientX - container.left - rect.x) / Math.max(rect.width, 1), 0), 1);
  const fy = Math.min(Math.max((clientY - container.top - rect.y) / Math.max(rect.height, 1), 0), 1);
  return {
    x: Math.min(Math.round(fx * sessionWidth), Math.max(sessionWidth - 1, 0)),
    y: Math.min(Math.round(fy * sessionHeight), Math.max(sessionHeight - 1, 0)),
  };
}

/* ---------------- 滚轮 / 键盘 ---------------- */

/**
 * 浏览器滚轮增量 → scrcpy scroll 值域 [-1,1]。
 * 符号：浏览器 deltaY>0 是向下滚（看下方内容），scrcpy vscroll
 * 正值是向上滚（与 Mac 版 scrollingDeltaY 直传同口径），故取反。
 * 触控板精确增量（deltaMode=0 且小步高频）除 160 钳 ±0.25，
 * 鼠标滚轮格（deltaMode=1）每格 0.1、页（2）每页 0.5，
 * 与 Mac 版 mirrorScrollValue 的手感调校一致。
 */
export function mirrorScrollValue(delta: number, deltaMode: number): number {
  const raw =
    deltaMode === 1 ? -delta * 0.1 :
    deltaMode === 2 ? -delta * 0.5 :
    -delta / 160;
  return Math.min(Math.max(raw, -0.25), 0.25);
}

/** 特殊键 → Android keycode（与 Mac 版 MirrorVideoView.keyDown 同表）。 */
export const MIRROR_SPECIAL_KEYS: Record<string, number> = {
  Enter: 66,
  Escape: 4,
  Backspace: 67,
  Delete: 112,
  Tab: 61,
  ArrowLeft: 21,
  ArrowRight: 22,
  ArrowDown: 20,
  ArrowUp: 19,
  Home: 122,
  End: 123,
  PageUp: 92,
  PageDown: 93,
};

/** 是否为可直接注入的单字符文本（无修饰键的可见字符）。 */
export function isInjectableText(key: string): boolean {
  return key.length === 1 && key >= " " && key !== "\u007f";
}
