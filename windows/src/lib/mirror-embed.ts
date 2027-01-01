/**
 * 自建一体投屏窗的真嵌入纯逻辑（可单测，无副作用）：
 * Rust 后端帧消息解析、H.264 Annex-B → AVCC（WebCodecs 用）、
 * 画面坐标映射、滚轮归一化、键盘映射。
 * 帧消息格式与 src-tauri/src/mirror_embed.rs 对齐。
 */

export type EmbedMessage =
  | { kind: "session"; width: number; height: number }
  | { kind: "config"; payload: Uint8Array }
  | { kind: "media"; keyFrame: boolean; ptsUs: number; payload: Uint8Array }
  | { kind: "resync" }
  | { kind: "ended"; message: string }
  | { kind: "device"; name: string }
  | { kind: "clipboard"; text: string }
  | { kind: "audio-status"; state: string }
  | { kind: "audio-config"; payload: Uint8Array }
  | { kind: "audio-media"; ptsUs: number; payload: Uint8Array };

const decoder = new TextDecoder();

/** 解析一条后端帧消息；格式不对返回 null（不猜、不崩）。 */
export function parseEmbedMessage(data: ArrayBuffer | Uint8Array): EmbedMessage | null {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes.length === 0) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  switch (bytes[0]) {
    case 1:
      if (bytes.length < 9) return null;
      return {
        kind: "session",
        width: view.getUint32(1),
        height: view.getUint32(5),
      };
    case 2:
      return { kind: "config", payload: bytes.subarray(1) };
    case 3: {
      if (bytes.length < 10) return null;
      const pts = view.getBigUint64(2);
      return {
        kind: "media",
        keyFrame: bytes[1] === 1,
        // PTS 微秒，Number 精度足够（2^53 微秒 ≈ 285 年）
        ptsUs: Number(pts),
        payload: bytes.subarray(10),
      };
    }
    case 4:
      return { kind: "resync" };
    case 5:
      return { kind: "ended", message: decoder.decode(bytes.subarray(1)) };
    case 6:
      return { kind: "device", name: decoder.decode(bytes.subarray(1)) };
    case 7:
      return { kind: "clipboard", text: decoder.decode(bytes.subarray(1)) };
    case 8:
      return { kind: "audio-status", state: decoder.decode(bytes.subarray(1)) };
    case 9:
      return { kind: "audio-config", payload: bytes.subarray(1) };
    case 10: {
      if (bytes.length < 9) return null;
      return {
        kind: "audio-media",
        ptsUs: Number(view.getBigUint64(1)),
        payload: bytes.subarray(9),
      };
    }
    default:
      return null;
  }
}

/* ---------------- H.264 Annex-B 处理 ---------------- */

/** 切 Annex-B NAL 单元（去掉 000001 / 00000001 起始码）。 */
export function splitAnnexB(data: Uint8Array): Uint8Array[] {
  const starts: { index: number; codeLen: number }[] = [];
  for (let i = 0; i + 3 <= data.length; i++) {
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 0 && data[i + 3] === 1) {
      starts.push({ index: i, codeLen: 4 });
      i += 3;
    } else if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
      starts.push({ index: i, codeLen: 3 });
      i += 2;
    }
  }
  const nals: Uint8Array[] = [];
  for (let s = 0; s < starts.length; s++) {
    const start = starts[s]!.index + starts[s]!.codeLen;
    const end = s + 1 < starts.length ? starts[s + 1]!.index : data.length;
    if (end > start) nals.push(data.subarray(start, end));
  }
  return nals;
}

export const nalType = (nal: Uint8Array): number => (nal.length > 0 ? nal[0]! & 0x1f : 0);

/** 从 config 包提取 SPS/PPS；缺任一返回 null。 */
export function extractSpsPps(
  data: Uint8Array,
): { sps: Uint8Array; pps: Uint8Array } | null {
  let sps: Uint8Array | null = null;
  let pps: Uint8Array | null = null;
  for (const nal of splitAnnexB(data)) {
    if (nalType(nal) === 7) sps = nal;
    else if (nalType(nal) === 8) pps = nal;
  }
  return sps && pps ? { sps, pps } : null;
}

/** WebCodecs codec 串：avc1.PPCCLL（SPS 第 1–3 字节十六进制）。 */
export function codecStringFromSps(sps: Uint8Array): string {
  const hex = (b: number) => b.toString(16).padStart(2, "0");
  return `avc1.${hex(sps[1] ?? 0x64)}${hex(sps[2] ?? 0)}${hex(sps[3] ?? 0x28)}`;
}

/** 构建 avcC（AVCDecoderConfigurationRecord）作 VideoDecoder description。 */
export function buildAvcC(sps: Uint8Array, pps: Uint8Array): Uint8Array {
  const out = new Uint8Array(11 + sps.length + pps.length);
  out[0] = 1; // configurationVersion
  out[1] = sps[1] ?? 0x64;
  out[2] = sps[2] ?? 0;
  out[3] = sps[3] ?? 0x28;
  out[4] = 0xff; // 6 bits reserved + lengthSizeMinusOne=3（4 字节长度）
  out[5] = 0xe1; // 3 bits reserved + numSPS=1
  out[6] = (sps.length >> 8) & 0xff;
  out[7] = sps.length & 0xff;
  out.set(sps, 8);
  const ppsAt = 8 + sps.length;
  out[ppsAt] = 1; // numPPS
  out[ppsAt + 1] = (pps.length >> 8) & 0xff;
  out[ppsAt + 2] = pps.length & 0xff;
  out.set(pps, ppsAt + 3);
  return out;
}

/**
 * Annex-B → AVCC（4 字节长度前缀）。去掉 SPS/PPS/AUD：
 * 解码器已用 avcC description 配置，带内再出现参数集部分
 * 实现会报错；AUD 对解码无用。
 */
export function annexBToAvcc(data: Uint8Array): Uint8Array {
  const nals = splitAnnexB(data).filter((nal) => {
    const t = nalType(nal);
    return t !== 7 && t !== 8 && t !== 9;
  });
  const total = nals.reduce((sum, nal) => sum + 4 + nal.length, 0);
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  let offset = 0;
  for (const nal of nals) {
    view.setUint32(offset, nal.length);
    out.set(nal, offset + 4);
    offset += 4 + nal.length;
  }
  return out;
}

export const hasIdr = (data: Uint8Array): boolean =>
  splitAnnexB(data).some((nal) => nalType(nal) === 5);

/* ---------------- 坐标 / 滚轮 / 键盘映射 ---------------- */

/** 画面在舞台里的实际显示矩形（object-fit: contain 留边后）。 */
export function displayedRect(
  stage: { width: number; height: number },
  session: { width: number; height: number },
): { x: number; y: number; width: number; height: number } {
  if (stage.width <= 0 || stage.height <= 0 || session.width <= 0 || session.height <= 0) {
    return { x: 0, y: 0, width: stage.width, height: stage.height };
  }
  const scale = Math.min(stage.width / session.width, stage.height / session.height);
  const width = session.width * scale;
  const height = session.height * scale;
  return { x: (stage.width - width) / 2, y: (stage.height - height) / 2, width, height };
}

/** 舞台内指针坐标（相对舞台左上）→ 设备像素坐标（钳进画面）。 */
export function devicePoint(
  stage: { width: number; height: number },
  session: { width: number; height: number },
  px: number,
  py: number,
): { x: number; y: number } {
  const rect = displayedRect(stage, session);
  const fx = Math.min(Math.max((px - rect.x) / Math.max(rect.width, 1), 0), 1);
  const fy = Math.min(Math.max((py - rect.y) / Math.max(rect.height, 1), 0), 1);
  return {
    x: Math.round(fx * session.width),
    y: Math.round(fy * session.height),
  };
}

/**
 * 浏览器滚轮 → scrcpy 滚动量（-1..1 定点）。
 * 浏览器 deltaY 正=向下滚，scrcpy vs 正=向上滚（与 Mac 端
 * scrollingDeltaY 同向），故取反。像素模式一格约 100px → 0.25；
 * 行模式一格约 3 行 → 0.25；页模式直接钳制。单次钳 ±0.5 防一滑多屏。
 */
export function wheelToScroll(delta: number, deltaMode: number): number {
  const raw =
    deltaMode === 1 ? delta / 12 : deltaMode === 2 ? delta : delta / 400;
  return raw === 0 ? 0 : Math.min(Math.max(-raw, -0.5), 0.5);
}

export type EmbedKeyAction =
  | { kind: "key"; code: number }
  | { kind: "text"; text: string }
  | null;

/**
 * 一体窗键盘 → 手机注入。特殊键走 Android keycode，可打印字符
 * 走文本注入（打字进手机）；带 Ctrl/Cmd/Alt 的组合不抢
 * （Ctrl+V 粘贴另走 paste 事件）。字母键不再当快捷键，
 * 避免打字误触主页/返回（按钮在侧栏/底栏）。
 */
export function embedKeyForEvent(event: {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
}): EmbedKeyAction {
  if (event.ctrlKey || event.metaKey || event.altKey) return null;
  switch (event.key) {
    case "Enter":
      return { kind: "key", code: 66 };
    case "Backspace":
      return { kind: "key", code: 67 };
    case "Escape":
      return { kind: "key", code: 4 };
    case "Tab":
      return { kind: "key", code: 61 };
    case "ArrowUp":
      return { kind: "key", code: 19 };
    case "ArrowDown":
      return { kind: "key", code: 20 };
    case "ArrowLeft":
      return { kind: "key", code: 21 };
    case "ArrowRight":
      return { kind: "key", code: 22 };
    case "Delete":
      return { kind: "key", code: 112 };
    case "Home":
      return { kind: "key", code: 122 };
    case "End":
      return { kind: "key", code: 123 };
    case "PageUp":
      return { kind: "key", code: 92 };
    case "PageDown":
      return { kind: "key", code: 93 };
    default:
      if (event.key.length === 1 && event.key >= " ") {
        return { kind: "text", text: event.key };
      }
      return null;
  }
}

/** 录屏时长文案 mm:ss。 */
export function recordElapsedText(startedAtMs: number, nowMs: number): string {
  const total = Math.max(0, Math.floor((nowMs - startedAtMs) / 1000));
  const mm = String(Math.floor(total / 60)).padStart(2, "0");
  const ss = String(total % 60).padStart(2, "0");
  return `${mm}:${ss}`;
}
