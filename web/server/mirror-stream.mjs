/**
 * 自建一体投屏流（网页版真嵌入）：Node 后端自己拉起手机上的
 * scrcpy-server（随包 jar），经 adb forward 连 video/audio/control
 * 三条 socket，把 H.264 Annex-B 帧与 Opus 音频包经手写 WebSocket
 * 推给前端 WebCodecs 解码显示/播放；鼠标/滚轮/键盘/按钮走
 * control socket 注入。音频失败（安卓 <11 禁用、采集失败）只报
 * 状态、绝不断画面。
 * 协议与 macos/Sources/MirrorWindow.swift 同口径（握手重试、12 字节
 * 媒体包头、control 消息布局），零运行时依赖。
 *
 * 会话模型：POST /api/mirror/start 只登记会话（校验 adb/jar/画质），
 * 前端弹窗/页内窗连上 WS 才真正启动 server 流；观看窗断开只停流、
 * 会话保留（多开切换设备时切回自动重启流），显式 stop 才注销会话。
 * 原生模式不走这里，仍是纯 scrcpy 窗口无控件。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";

import { runRaw, ValidationError } from "./runner.mjs";
import { BUNDLED_TOOLS_DIR, isToolFileName, resolveTool } from "./tools.mjs";

/** 画质档位 → server 参数（与前端 QUALITY_PRESETS 同口径，码率用数值）。 */
export const MIRROR_QUALITY_PRESETS = {
  "流畅": { maxSize: 1024, bitRate: 2_000_000, maxFps: 30 },
  "均衡": { maxSize: 1440, bitRate: 8_000_000, maxFps: 60 },
  "清晰": { maxSize: 1920, bitRate: 16_000_000, maxFps: 60 },
};

/** 同时登记的自建投屏会话上限（与多设备上限一致）。 */
export const MAX_MIRROR_SESSIONS = 4;

/** 推给前端的二进制帧头：u8 kind + u64 pts（微秒），其后 Annex-B 载荷。 */
export const MIRROR_FRAME_CONFIG = 1;
export const MIRROR_FRAME_KEYFRAME = 2;
export const MIRROR_FRAME_DELTA = 3;
export const MIRROR_FRAME_AUDIO_CONFIG = 4;
export const MIRROR_FRAME_AUDIO = 5;

const MAX_VIDEO_PACKET_BYTES = 16_000_000;
const MAX_AUDIO_PACKET_BYTES = 1_000_000;
const MAX_WS_MESSAGE_BYTES = 1024 * 1024;
const CLIENT_BACKPRESSURE_BYTES = 4 * 1024 * 1024;

/* ---------------- scrcpy-server jar 解析 ---------------- */

/**
 * 找随包 scrcpy-server jar。web/bundle-tools.sh 把它放进 web/tools/
 * （与 adb/scrcpy 同目录）；系统装的 scrcpy 则在 ../share/scrcpy/ 下
 * （Homebrew 布局）或与 scrcpy.exe 同目录（Windows 官方包布局）。
 * TWINLINK_SCRCPY_SERVER 可显式指定（文件名须是 scrcpy-server[.jar]）。
 */
export function scrcpyServerCandidates({
  env = process.env,
  scrcpyPath = null,
  toolsDir = null,
} = {}) {
  const candidates = [];
  const configured = env.TWINLINK_SCRCPY_SERVER;
  if (typeof configured === "string" && configured.trim()) {
    candidates.push(configured.trim());
  }
  candidates.push(path.join(env.TWINLINK_TOOLS_DIR || toolsDir || BUNDLED_TOOLS_DIR, "scrcpy-server"));
  if (scrcpyPath) {
    const dir = path.dirname(scrcpyPath);
    candidates.push(path.join(dir, "scrcpy-server"));
    candidates.push(path.join(dir, "..", "share", "scrcpy", "scrcpy-server"));
  }
  candidates.push(
    "/opt/homebrew/share/scrcpy/scrcpy-server",
    "/usr/local/share/scrcpy/scrcpy-server",
    "/usr/share/scrcpy/scrcpy-server",
  );
  return [...new Set(candidates.map((p) => path.normalize(p)))];
}

export function resolveScrcpyServerJar(options = {}) {
  for (const candidate of scrcpyServerCandidates(options)) {
    const base = path.basename(candidate).toLowerCase();
    if (base !== "scrcpy-server" && base !== "scrcpy-server.jar") continue;
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // 不存在就试下一个候选。
    }
  }
  return null;
}

/** 从 `scrcpy --version` 输出解析版本号（server 启动参数须与 jar 版本一致）。 */
export function parseScrcpyVersion(output) {
  const match = /scrcpy\s+(\d+\.\d+(?:\.\d+)?)/i.exec(String(output ?? ""));
  return match ? match[1] : null;
}

/* ---------------- control 消息（与 MirrorWindow.swift 同布局） ---------------- */

function beBuffer(size, fill) {
  const buf = Buffer.alloc(size);
  fill(buf);
  return buf;
}

/** 注入按键：type0 | u8 action(0按下/1抬起) | i32 code | i32 repeat | i32 meta。 */
export function buildKeyMessage(code, action) {
  return beBuffer(14, (buf) => {
    buf[0] = 0;
    buf[1] = action;
    buf.writeInt32BE(code, 2);
    buf.writeInt32BE(0, 6);
    buf.writeInt32BE(0, 10);
  });
}

/** 注入触摸：type2 | u8 action(0按下/1抬起/2移动) | i64 pointerId(-1=鼠标) |
 *  i32 x | i32 y | u16 画面宽 | u16 画面高 | u16 压力 | i32 actionButton | i32 buttons。 */
export function buildTouchMessage({ action, x, y, width, height }) {
  return beBuffer(32, (buf) => {
    buf[0] = 2;
    buf[1] = action;
    buf.writeBigInt64BE(-1n, 2);
    buf.writeInt32BE(x, 10);
    buf.writeInt32BE(y, 14);
    buf.writeUInt16BE(Math.min(width, 65_535), 18);
    buf.writeUInt16BE(Math.min(height, 65_535), 20);
    buf.writeUInt16BE(action === 1 ? 0 : 0xffff, 22);
    buf.writeInt32BE(1, 24);
    buf.writeInt32BE(action === 1 ? 0 : 1, 28);
  });
}

function scrollFixedPoint(value) {
  return Math.round(Math.min(Math.max(value, -1), 1) * 32_767);
}

/** 注入滚动：type3 | i32 x | i32 y | u16 宽 | u16 高 | i16 hscroll | i16 vscroll | i32 buttons。 */
export function buildScrollMessage({ x, y, width, height, dx, dy }) {
  return beBuffer(21, (buf) => {
    buf[0] = 3;
    buf.writeInt32BE(x, 1);
    buf.writeInt32BE(y, 5);
    buf.writeUInt16BE(Math.min(width, 65_535), 9);
    buf.writeUInt16BE(Math.min(height, 65_535), 11);
    buf.writeInt16BE(scrollFixedPoint(dx), 13);
    buf.writeInt16BE(scrollFixedPoint(dy), 15);
    buf.writeInt32BE(0, 17);
  });
}

/** 注入文本：type1 | u32 长度 | UTF-8。 */
export function buildTextMessage(text) {
  const utf8 = Buffer.from(text, "utf8");
  return beBuffer(5 + utf8.length, (buf) => {
    buf[0] = 1;
    buf.writeUInt32BE(utf8.length, 1);
    utf8.copy(buf, 5);
  });
}

/** 设置手机剪贴板：type9 | u64 sequence | u8 paste | u32 长度 | UTF-8。 */
export function buildSetClipboardMessage(text, { paste = true, sequence = 0n } = {}) {
  const utf8 = Buffer.from(text, "utf8");
  return beBuffer(14 + utf8.length, (buf) => {
    buf[0] = 9;
    buf.writeBigUInt64BE(BigInt(sequence), 1);
    buf[9] = paste ? 1 : 0;
    buf.writeUInt32BE(utf8.length, 10);
    utf8.copy(buf, 14);
  });
}

/** 取手机剪贴板：type8 | u8 copyKey(0只取/1复制/2剪切)。 */
export function buildGetClipboardMessage(copyKey = 0) {
  return Buffer.from([8, copyKey]);
}

/** 屏幕电源：type10 | u8 on。熄屏投屏开流时关、停流时恢复。 */
export function buildDisplayPowerMessage(on) {
  return Buffer.from([10, on ? 1 : 0]);
}

/** 重置视频（请求关键帧）：type17。新观看窗中途接入/等关键帧时发，
 * 否则静态画面下编码器不产 IDR，观看窗一直黑屏等帧。 */
export function buildResetVideoMessage() {
  return Buffer.from([17]);
}

/**
 * scid：8 位十六进制。server 用 Integer.parseInt(scid, 16) 解析，
 * 必须落在有符号 int 范围内：随机 32 位不掩符号位时约一半概率
 * >= 0x80000000 直接 NumberFormatException 退出（2027-01-01 真机
 * 补测：投屏约一半概率起不来，报错只剩堆栈尾行）。与 Mac/Windows
 * 同构实现一致掩 0x7fffffff，并保证非零。
 */
export function formatScid(value) {
  return ((value & 0x7fff_ffff) | 1).toString(16).padStart(8, "0");
}

export function randomScid() {
  return formatScid(crypto.randomBytes(4).readUInt32BE(0));
}

const clampInt = (value, min, max) =>
  Math.min(max, Math.max(min, Math.round(value)));

/**
 * 前端 WS 控制 JSON → control socket 字节。非法/越界返回 null（丢弃，
 * 不让一条坏消息断流）。坐标按当前画面尺寸钳制；尺寸未知时触摸/滚动丢弃。
 */
export function parseClientControl(message, { width = 0, height = 0 } = {}) {
  if (!message || typeof message !== "object") return null;
  switch (message.t) {
    case "key": {
      const code = message.code;
      if (!Number.isInteger(code) || code < 0 || code > 1000) return null;
      return Buffer.concat([buildKeyMessage(code, 0), buildKeyMessage(code, 1)]);
    }
    case "touch": {
      const { action, x, y } = message;
      if (![0, 1, 2].includes(action)) return null;
      if (!Number.isFinite(x) || !Number.isFinite(y) || width <= 0 || height <= 0) return null;
      return buildTouchMessage({
        action,
        x: clampInt(x, 0, width - 1),
        y: clampInt(y, 0, height - 1),
        width,
        height,
      });
    }
    case "scroll": {
      const { x, y, dx, dy } = message;
      if (![x, y, dx, dy].every(Number.isFinite) || width <= 0 || height <= 0) return null;
      return buildScrollMessage({
        x: clampInt(x, 0, width - 1),
        y: clampInt(y, 0, height - 1),
        width,
        height,
        dx,
        dy,
      });
    }
    case "text": {
      if (typeof message.text !== "string" || !message.text) return null;
      if (Buffer.byteLength(message.text, "utf8") > 4096) return null;
      return buildTextMessage(message.text);
    }
    case "clipboard": {
      if (typeof message.text !== "string" || !message.text) return null;
      if (Buffer.byteLength(message.text, "utf8") > 64 * 1024) return null;
      return buildSetClipboardMessage(message.text, {
        paste: message.paste !== false,
        sequence: BigInt(Date.now()),
      });
    }
    case "get-clipboard": {
      const copyKey = [0, 1, 2].includes(message.copyKey) ? message.copyKey : 0;
      return buildGetClipboardMessage(copyKey);
    }
    default:
      return null;
  }
}

/* ---------------- 视频包解析 ---------------- */

/** Annex-B 载荷里有没有 IDR 关键帧（NAL type 5）。 */
export function h264PayloadIsKeyframe(payload) {
  for (let i = 0; i + 3 < payload.length; i += 1) {
    if (payload[i] === 0 && payload[i + 1] === 0 && payload[i + 2] === 1) {
      if ((payload[i + 3] & 0x1f) === 5) return true;
      i += 2;
    }
  }
  return false;
}

/**
 * scrcpy 媒体包流解析（握手之后的字节流）：
 * 每包 12 字节头。最高位=session 包（u32 flags | u32 宽 | u32 高，
 * 旋转/分辨率变化时重发）；否则 u64 flags（bit62=config、bit61=
 * key frame，低 61 位为 PTS 微秒）+ u32 载荷长度 + Annex-B 载荷。
 * PTS 必须掩掉 bit61：不掩时关键帧 timestamp 溢出 long long，
 * WebCodecs 构造 EncodedVideoChunk 直接抛错、画面永远不出
 * （2027-01-01 真机补测，与 Windows mirror_embed 同口径）。
 */
export class ScrcpyVideoParser {
  constructor() {
    this.buffer = Buffer.alloc(0);
  }

  /** 喂入任意分片，返回完整事件数组；包头非法抛错（上层断流报错）。 */
  push(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    const events = [];
    for (;;) {
      if (this.buffer.length < 12) break;
      const flags = this.buffer.readBigUInt64BE(0);
      if (flags >> 63n === 1n) {
        const width = this.buffer.readUInt32BE(4);
        const height = this.buffer.readUInt32BE(8);
        this.buffer = this.buffer.subarray(12);
        if (width > 0 && height > 0) events.push({ type: "session", width, height });
        continue;
      }
      const size = this.buffer.readUInt32BE(8);
      if (size <= 0 || size > MAX_VIDEO_PACKET_BYTES) {
        throw new Error(`投屏视频包长度非法（${size}），流已损坏`);
      }
      if (this.buffer.length < 12 + size) break;
      const payload = Buffer.from(this.buffer.subarray(12, 12 + size));
      this.buffer = this.buffer.subarray(12 + size);
      const config = ((flags >> 62n) & 1n) === 1n;
      events.push({
        type: "packet",
        config,
        keyframe:
          !config &&
          (((flags >> 61n) & 1n) === 1n || h264PayloadIsKeyframe(payload)),
        ptsMicros: flags & ((1n << 61n) - 1n),
        payload,
      });
    }
    return events;
  }
}

/**
 * audio socket 首 4 字节 codec id → 状态：0=禁用（安卓 <11 自动
 * 禁用）、1=采集失败（如安卓 11 未解锁亮屏）、其余为编码名。
 * 禁用/失败时 server 不再发音频包，但 socket 与画面都保持。
 */
export function parseAudioCodecId(id) {
  switch (id >>> 0) {
    case 0: return "disabled";
    case 1: return "error";
    case 0x6f707573: return "opus";
    case 0x00616163: return "aac";
    case 0x00726177: return "raw";
    default: return "unknown";
  }
}

/**
 * control socket 回程消息解析：type0 剪贴板（u32 长度 + UTF-8）、
 * type1 剪贴板确认（u64 sequence）。未知 type 无法重同步，停解析。
 */
export class ScrcpyControlParser {
  constructor() {
    this.buffer = Buffer.alloc(0);
    this.broken = false;
  }

  push(chunk) {
    if (this.broken) return [];
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    const events = [];
    for (;;) {
      if (this.buffer.length < 1) break;
      const type = this.buffer[0];
      if (type === 0) {
        if (this.buffer.length < 5) break;
        const size = this.buffer.readUInt32BE(1);
        if (size > 1024 * 1024) { this.broken = true; break; }
        if (this.buffer.length < 5 + size) break;
        events.push({
          type: "clipboard",
          text: this.buffer.subarray(5, 5 + size).toString("utf8"),
        });
        this.buffer = this.buffer.subarray(5 + size);
      } else if (type === 1) {
        if (this.buffer.length < 9) break;
        this.buffer = this.buffer.subarray(9);
      } else {
        this.broken = true;
        break;
      }
    }
    return events;
  }
}

/* ---------------- 手写 WebSocket（RFC 6455 子集，零依赖） ---------------- */

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export function wsAcceptKey(key) {
  return crypto.createHash("sha1").update(`${key}${WS_GUID}`).digest("base64");
}

/** 编码一帧。服务端发不带掩码；mask 给定时按客户端帧编码（单测用）。 */
export function encodeWsFrame(payload, opcode = 2, { mask = null } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
  const length = data.length;
  let header;
  if (length < 126) {
    header = Buffer.alloc(2);
    header[1] = length;
  } else if (length <= 0xffff) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  header[0] = 0x80 | opcode;
  if (!mask) return Buffer.concat([header, data]);
  header[1] |= 0x80;
  const masked = Buffer.alloc(length);
  for (let i = 0; i < length; i += 1) masked[i] = data[i] ^ mask[i % 4];
  return Buffer.concat([header, mask, masked]);
}

/**
 * 增量帧解析：处理掩码、分片重组、ping/pong/close 控制帧。
 * 超过 maxMessageBytes 的消息抛错（上层以 1009 关闭）。
 */
export class WsFrameParser {
  constructor({ maxMessageBytes = MAX_WS_MESSAGE_BYTES } = {}) {
    this.buffer = Buffer.alloc(0);
    this.maxMessageBytes = maxMessageBytes;
    this.fragments = null; // { opcode, chunks, size }
  }

  push(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    const frames = [];
    for (;;) {
      if (this.buffer.length < 2) break;
      const fin = (this.buffer[0] & 0x80) !== 0;
      const opcode = this.buffer[0] & 0x0f;
      const masked = (this.buffer[1] & 0x80) !== 0;
      let length = this.buffer[1] & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (this.buffer.length < offset + 2) break;
        length = this.buffer.readUInt16BE(offset);
        offset += 2;
      } else if (length === 127) {
        if (this.buffer.length < offset + 8) break;
        const big = this.buffer.readBigUInt64BE(offset);
        if (big > BigInt(this.maxMessageBytes)) {
          throw new Error("WebSocket 消息太大了");
        }
        length = Number(big);
        offset += 8;
      }
      if (length > this.maxMessageBytes) throw new Error("WebSocket 消息太大了");
      let mask = null;
      if (masked) {
        if (this.buffer.length < offset + 4) break;
        mask = this.buffer.subarray(offset, offset + 4);
        offset += 4;
      }
      if (this.buffer.length < offset + length) break;
      let payload = Buffer.from(this.buffer.subarray(offset, offset + length));
      this.buffer = this.buffer.subarray(offset + length);
      if (mask) {
        for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
      }
      if (opcode === 0) {
        // 续帧：并入分片消息，fin 时整体吐出。
        if (!this.fragments) throw new Error("WebSocket 分片续帧没有起始帧");
        this.fragments.chunks.push(payload);
        this.fragments.size += payload.length;
        if (this.fragments.size > this.maxMessageBytes) {
          throw new Error("WebSocket 消息太大了");
        }
        if (fin) {
          frames.push({
            opcode: this.fragments.opcode,
            payload: Buffer.concat(this.fragments.chunks),
          });
          this.fragments = null;
        }
        continue;
      }
      if ((opcode === 1 || opcode === 2) && !fin) {
        if (this.fragments) throw new Error("WebSocket 分片消息未结束又来新消息");
        this.fragments = { opcode, chunks: [payload], size: payload.length };
        continue;
      }
      frames.push({ opcode, payload });
    }
    return frames;
  }
}

/**
 * 把升级后的裸 socket 包成连接对象：{ sendText, sendBinary, close,
 * bufferedAmount, onMessage, onClose }。心跳 ping，超时无 pong 断开。
 */
export function createWsConnection(socket, { pingIntervalMs = 20_000 } = {}) {
  const parser = new WsFrameParser();
  let messageHandler = null;
  let closeHandler = null;
  let closed = false;
  let pongAlive = true;

  const connection = {
    get bufferedAmount() {
      return socket.writableLength ?? 0;
    },
    get closed() {
      return closed;
    },
    onMessage(handler) {
      messageHandler = handler;
    },
    onClose(handler) {
      closeHandler = handler;
    },
    sendText(text) {
      if (closed || socket.destroyed) return false;
      socket.write(encodeWsFrame(text, 1));
      return true;
    },
    sendBinary(buffer) {
      if (closed || socket.destroyed) return false;
      socket.write(encodeWsFrame(buffer, 2));
      return true;
    },
    close(code = 1000, reason = "") {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      try {
        const reasonBytes = Buffer.from(String(reason).slice(0, 100), "utf8");
        const payload = Buffer.alloc(2 + reasonBytes.length);
        payload.writeUInt16BE(code, 0);
        reasonBytes.copy(payload, 2);
        if (!socket.destroyed) socket.write(encodeWsFrame(payload, 8));
      } catch {
        // 关帧发不出去就直接断。
      }
      socket.end();
      const killer = setTimeout(() => socket.destroy(), 500);
      killer.unref?.();
    },
  };

  const heartbeat = setInterval(() => {
    if (closed) return;
    if (!pongAlive) {
      socket.destroy();
      return;
    }
    pongAlive = false;
    if (!socket.destroyed) socket.write(encodeWsFrame(Buffer.alloc(0), 9));
  }, pingIntervalMs);
  heartbeat.unref?.();

  function emitClose() {
    if (closed) {
      // 主动 close() 后 socket 的 close 事件也要通知上层一次。
      if (closeHandler) {
        const handler = closeHandler;
        closeHandler = null;
        handler();
      }
      return;
    }
    closed = true;
    clearInterval(heartbeat);
    const handler = closeHandler;
    closeHandler = null;
    handler?.();
  }

  socket.on("data", (chunk) => {
    let frames;
    try {
      frames = parser.push(chunk);
    } catch {
      connection.close(1009, "message too big");
      socket.destroy();
      emitClose();
      return;
    }
    for (const frame of frames) {
      if (frame.opcode === 9) {
        if (!socket.destroyed) socket.write(encodeWsFrame(frame.payload, 10));
      } else if (frame.opcode === 10) {
        pongAlive = true;
      } else if (frame.opcode === 8) {
        connection.close(1000);
        emitClose();
        return;
      } else if (frame.opcode === 1) {
        messageHandler?.(frame.payload.toString("utf8"));
      } else if (frame.opcode === 2) {
        messageHandler?.(frame.payload);
      }
    }
  });
  socket.on("error", () => emitClose());
  // HTTP 升级 socket 是半开的：对端断开只发 FIN（end），不主动 end
  // 本端就永远等不到 close，观看窗断开要拖到心跳超时才被发现。
  socket.on("end", () => {
    socket.end();
    emitClose();
  });
  socket.on("close", () => emitClose());
  return connection;
}

/* ---------------- 带缓冲的 socket 读（握手 readExact 不丢字节） ---------------- */

class BufferedSocket {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.waiters = [];
    this.dataHandler = null;
    this.closeHandler = null;
    this.ended = false;
    socket.on("data", (chunk) => {
      if (this.dataHandler) {
        this.dataHandler(chunk);
        return;
      }
      this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
      this.pump();
    });
    const onEnd = () => {
      if (this.ended) return;
      this.ended = true;
      for (const waiter of this.waiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error("连接已断开"));
      }
      this.closeHandler?.();
    };
    socket.on("error", onEnd);
    socket.on("close", onEnd);
  }

  pump() {
    while (this.waiters.length && this.buffer.length >= this.waiters[0].count) {
      const waiter = this.waiters.shift();
      clearTimeout(waiter.timer);
      const out = Buffer.from(this.buffer.subarray(0, waiter.count));
      this.buffer = this.buffer.subarray(waiter.count);
      waiter.resolve(out);
    }
  }

  readExact(count, timeoutMs) {
    if (this.ended) return Promise.reject(new Error("连接已断开"));
    return new Promise((resolve, reject) => {
      const waiter = { count, resolve, reject, timer: null };
      if (timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          this.waiters = this.waiters.filter((w) => w !== waiter);
          reject(new Error("读取超时"));
        }, timeoutMs);
        waiter.timer.unref?.();
      }
      this.waiters.push(waiter);
      this.pump();
    });
  }

  /** 握手后切流式：先把缓冲余量喂给 handler，再直通后续数据。 */
  setDataHandler(handler) {
    this.dataHandler = handler;
    if (this.buffer.length) {
      const rest = this.buffer;
      this.buffer = Buffer.alloc(0);
      handler(rest);
    }
  }

  onClose(handler) {
    this.closeHandler = handler;
    if (this.ended) handler();
  }

  write(buffer) {
    if (!this.socket.destroyed) this.socket.write(buffer);
  }

  destroy() {
    this.socket.destroy();
  }
}

function connectTcp(port, timeoutMs, connectImpl) {
  return new Promise((resolve, reject) => {
    const socket = connectImpl({ host: "127.0.0.1", port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("连接超时"));
    }, timeoutMs);
    timer.unref?.();
    socket.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.setNoDelay?.(true);
      resolve(socket);
    });
  });
}

const sleep = (ms) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms);
  timer.unref?.();
});

/** 推给前端的一帧：9 字节头（kind + pts 微秒）+ Annex-B 载荷。 */
export function encodeMirrorFrame(kind, ptsMicros, payload) {
  const header = Buffer.alloc(9);
  header[0] = kind;
  header.writeBigUInt64BE(BigInt(ptsMicros), 1);
  return Buffer.concat([header, payload]);
}

/* ---------------- 会话管理 ---------------- */

export function createMirrorStreamManager({
  env = process.env,
  platform = process.platform,
  spawnImpl = spawn,
  execImpl = runRaw,
  connectImpl = net.connect,
  logger = console,
  handshakeAttempts = 60,
  handshakeDelayMs = 200,
  toolsDir = null,
} = {}) {
  const sessions = new Map(); // serial -> session
  const versionCache = new Map(); // scrcpyPath -> Promise<string>

  function resolveAdb(adbPath) {
    if (typeof adbPath === "string" && adbPath.trim()) {
      const trimmed = adbPath.trim();
      if (isToolFileName(trimmed, "adb") && fs.existsSync(trimmed)) return trimmed;
    }
    return resolveTool("adb", "", { env, platform }).path;
  }

  function resolveScrcpy(scrcpyPath) {
    if (typeof scrcpyPath === "string" && scrcpyPath.trim()) {
      const trimmed = scrcpyPath.trim();
      if (isToolFileName(trimmed, "scrcpy") && fs.existsSync(trimmed)) return trimmed;
    }
    return resolveTool("scrcpy", "", { env, platform }).path;
  }

  async function serverVersion(scrcpyPath) {
    if (env.TWINLINK_SCRCPY_SERVER_VERSION) {
      return env.TWINLINK_SCRCPY_SERVER_VERSION;
    }
    if (!scrcpyPath) return "5.2"; // 与 Mac 版随包 jar 同口径兜底
    if (!versionCache.has(scrcpyPath)) {
      versionCache.set(
        scrcpyPath,
        execImpl(scrcpyPath, ["--version"], { timeoutMs: 5_000, env })
          .then((result) => parseScrcpyVersion(`${result.stdout}\n${result.stderr}`) ?? "5.2")
          .catch(() => "5.2"),
      );
    }
    return versionCache.get(scrcpyPath);
  }

  /**
   * 登记会话（不启动流）：校验 serial/画质/adb/jar，缺了直接抛人话错误，
   * 主界面在开弹窗前就能报出来。已登记的同 serial 更新配置；
   * 正在推流且配置变了则重启流（新画质立刻生效）。
   */
  async function prepare({
    serial,
    quality = "均衡",
    adbPath = null,
    scrcpyPath = null,
    stayAwake = true,
    screenOff = false,
    clipboardSync = true,
  } = {}) {
    if (typeof serial !== "string" || !serial.trim() || serial.trim() !== serial ||
        serial.startsWith("-") || /[\s\u0000-\u001f]/.test(serial) || serial.length > 128) {
      throw new ValidationError("serial 不合法");
    }
    const preset = MIRROR_QUALITY_PRESETS[quality];
    if (!preset) throw new ValidationError(`画质档位不合法：${quality}`);
    const adb = resolveAdb(adbPath);
    if (!adb) throw new ValidationError("没找到 adb，自建投屏不可用，请在设置页指定 adb 路径");
    const scrcpy = resolveScrcpy(scrcpyPath);
    const jar = resolveScrcpyServerJar({ env, scrcpyPath: scrcpy, toolsDir });
    if (!jar) {
      throw new ValidationError(
        "找不到随包 scrcpy-server（web/tools/scrcpy-server），自建投屏不可用。" +
        "请重新打包随附工具，或用 TWINLINK_SCRCPY_SERVER 指定 jar 路径；也可以先切原生窗口投屏",
      );
    }
    const config = {
      quality,
      preset,
      adbPath: adb,
      scrcpyPath: scrcpy,
      jarPath: jar,
      stayAwake: stayAwake !== false,
      screenOff: screenOff === true,
      clipboardSync: clipboardSync !== false,
    };
    let session = sessions.get(serial);
    if (!session) {
      if (sessions.size >= MAX_MIRROR_SESSIONS) {
        throw new ValidationError(`最多同时投屏 ${MAX_MIRROR_SESSIONS} 台，先停掉一台再开这台`);
      }
      session = {
        serial,
        config,
        state: "prepared", // prepared | starting | streaming | error
        client: null,
        needsKeyframe: true,
        width: 0,
        height: 0,
        deviceName: "",
        configPayload: null,
        generation: 0,
        proc: null,
        video: null,
        audio: null,
        audioState: "pending", // pending|opus|aac|raw|disabled|error|unknown
        audioConfigPayload: null,
        audioPackets: 0,
        control: null,
        forwardPort: 0,
        lastError: "",
      };
      sessions.set(serial, session);
      return { ok: true, serial };
    }
    const changed = JSON.stringify(session.config) !== JSON.stringify(config);
    session.config = config;
    if (changed && session.client && session.state !== "prepared") {
      await teardownStream(session);
      void startStream(session);
    }
    return { ok: true, serial };
  }

  function sendText(session, data) {
    session.client?.sendText(JSON.stringify(data));
  }

  function failStream(session, generation, message) {
    if (session.generation !== generation) return;
    session.state = "error";
    session.lastError = message;
    logger.log?.(`自建投屏 ${session.serial} 出错：${message}`);
    sendText(session, { t: "error", message });
    void teardownStream(session, { keepState: true });
  }

  async function teardownStream(session, { keepState = false } = {}) {
    session.generation += 1;
    const { proc, video, audio, control, forwardPort, config } = session;
    if (session.audioPackets > 0 || session.audioState !== "pending") {
      logger.log?.(
        `自建投屏 ${session.serial} 音频 ${session.audioState}，转发 ${session.audioPackets} 包`,
      );
    }
    session.proc = null;
    session.video = null;
    session.audio = null;
    session.audioState = "pending";
    session.audioConfigPayload = null;
    session.audioPackets = 0;
    session.control = null;
    session.forwardPort = 0;
    session.configPayload = null;
    session.needsKeyframe = true;
    if (!keepState && session.state !== "error") session.state = "prepared";
    if (keepState) session.state = "error";
    // 熄屏投屏停流时恢复手机屏幕（与 scrcpy 客户端行为一致）。
    if (config.screenOff && control) {
      try { control.write(buildDisplayPowerMessage(true)); } catch { /* 已断就算了 */ }
    }
    video?.destroy();
    audio?.destroy();
    control?.destroy();
    if (proc && proc.exitCode === null) {
      proc.kill("SIGTERM");
      const exited = await Promise.race([
        new Promise((resolve) => proc.once("exit", () => resolve(true))),
        sleep(1_500).then(() => false),
      ]);
      if (!exited && proc.exitCode === null) proc.kill("SIGKILL");
    }
    if (forwardPort > 0) {
      await execImpl(config.adbPath, [
        "-s", session.serial, "forward", "--remove", `tcp:${forwardPort}`,
      ], { timeoutMs: 5_000, env }).catch(() => null);
    }
  }

  async function startStream(session) {
    if (session.state === "starting" || session.state === "streaming") return;
    const generation = session.generation + 1;
    session.generation = generation;
    session.state = "starting";
    session.lastError = "";
    const { config, serial } = session;
    const alive = () => session.generation === generation && sessions.get(serial) === session;
    try {
      const scid = randomScid();
      const remoteJar = `/data/local/tmp/twinlink-server-${scid}.jar`;
      const push = await execImpl(config.adbPath, ["-s", serial, "push", config.jarPath, remoteJar], {
        timeoutMs: 30_000,
        env,
      });
      if (!alive()) return;
      if (push.code !== 0) {
        throw new Error(`推送投屏服务到手机失败：${(push.stderr || push.stdout || "").trim() || `adb 退出码 ${push.code}`}`);
      }
      const forward = await execImpl(config.adbPath, [
        "-s", serial, "forward", "tcp:0", `localabstract:scrcpy_${scid}`,
      ], { timeoutMs: 10_000, env });
      if (!alive()) return;
      const port = Number.parseInt(String(forward.stdout).trim(), 10);
      if (forward.code !== 0 || !Number.isInteger(port) || port <= 0) {
        throw new Error(`建立投屏通道失败：${(forward.stderr || forward.stdout || "").trim()}`);
      }
      session.forwardPort = port;
      const version = await serverVersion(config.scrcpyPath);
      if (!alive()) return;
      const serverArgs =
        `CLASSPATH=${remoteJar} app_process / com.genymobile.scrcpy.Server ${version} ` +
        `log_level=info scid=${scid} tunnel_forward=true audio=true ` +
        `audio_codec=opus audio_bit_rate=128000 control=true ` +
        `video_codec=h264 max_size=${config.preset.maxSize} ` +
        `video_bit_rate=${config.preset.bitRate} max_fps=${config.preset.maxFps} ` +
        `cleanup=false stay_awake=${config.stayAwake} ` +
        `clipboard_autosync=${config.clipboardSync}`;
      const proc = spawnImpl(config.adbPath, ["-s", serial, "shell", serverArgs], {
        shell: false,
        windowsHide: true,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        env,
      });
      session.proc = proc;
      let procTail = "";
      const collect = (chunk) => {
        procTail = (procTail + chunk.toString("utf8")).slice(-2048);
      };
      proc.stdout?.on("data", collect);
      proc.stderr?.on("data", collect);
      proc.once("error", (err) => {
        if (alive() && session.state !== "prepared") {
          failStream(session, generation, `启动投屏服务失败：${err.message}`);
        }
      });
      proc.once("exit", (code) => {
        if (!alive()) return;
        if (session.state === "streaming" || session.state === "starting") {
          const lines = procTail.trim().split("\n").map((l) => l.trim()).filter(Boolean);
          // 堆栈尾行（如 RuntimeInit.main）对用户没用，优先报 ERROR/异常首行。
          const detail =
            lines.find((l) => /ERROR|Exception|Error:/.test(l)) ?? lines.pop() ?? "";
          failStream(
            session,
            generation,
            `手机上的投屏服务已退出（退出码 ${code ?? "?"}）${detail ? `：${detail}` : ""}。确认手机已解锁亮屏后点重连`,
          );
        }
      });

      // 握手重试（真机根因同 Mac）：adb forward 在手机端 server 还没
      // 监听时就会接受本机连接、随即断开，connect 成功不等于就绪。
      // 整组重连 video+audio+control 并重试读 dummy/设备名/codec；
      // 先开齐三条再读（顺序开读会死等 server 等下一条连接）。
      // socket 顺序固定 video→audio→control（server 按接受顺序分）。
      let established = null;
      for (let attempt = 0; attempt < handshakeAttempts && alive(); attempt += 1) {
        if (attempt > 0) await sleep(handshakeDelayMs);
        if (proc.exitCode !== null) break;
        let video = null;
        let audio = null;
        let control = null;
        try {
          // 顺序连接 video→audio→control（同 Mac 版）：server 按接受
          // 顺序区分三条 socket，并行连接有被交换的风险。
          const videoSocket = await connectTcp(port, 2_000, connectImpl);
          let audioSocket;
          let controlSocket;
          try {
            audioSocket = await connectTcp(port, 2_000, connectImpl);
            controlSocket = await connectTcp(port, 2_000, connectImpl);
          } catch (err) {
            videoSocket.destroy();
            audioSocket?.destroy();
            throw err;
          }
          video = new BufferedSocket(videoSocket);
          audio = new BufferedSocket(audioSocket);
          control = new BufferedSocket(controlSocket);
          await video.readExact(1, 2_000); // dummy byte
          const nameBytes = await video.readExact(64, 2_000); // 设备名（NUL 填充）
          const codecBytes = await video.readExact(4, 2_000);
          if (codecBytes.toString("ascii") !== "h264") {
            throw new Error(`手机回的视频编码不是 H.264（${codecBytes.toString("ascii")}）`);
          }
          session.deviceName = nameBytes.toString("utf8").replace(/\0.*$/s, "").trim();
          established = { video, audio, control };
          break;
        } catch {
          video?.destroy();
          audio?.destroy();
          control?.destroy();
        }
      }
      if (!alive()) return;
      if (!established) {
        throw new Error("投屏流握手失败（手机上的投屏服务没起来）。确认手机已解锁亮屏、adb 连接正常后点重连");
      }
      session.video = established.video;
      session.audio = established.audio;
      session.audioState = "pending";
      session.audioConfigPayload = null;
      session.audioPackets = 0;
      session.control = established.control;
      session.state = "streaming";
      session.needsKeyframe = true;
      if (config.screenOff) {
        established.control.write(buildDisplayPowerMessage(false));
      }
      sendText(session, {
        t: "ready",
        serial,
        deviceName: session.deviceName,
        quality: config.quality,
      });

      const controlParser = new ScrcpyControlParser();
      established.control.setDataHandler((chunk) => {
        for (const event of controlParser.push(chunk)) {
          if (event.type === "clipboard") {
            sendText(session, { t: "clipboard", text: event.text });
          }
        }
      });
      const videoParser = new ScrcpyVideoParser();
      established.video.setDataHandler((chunk) => {
        if (!alive()) return;
        let events;
        try {
          events = videoParser.push(chunk);
        } catch (err) {
          failStream(session, generation, err.message);
          return;
        }
        for (const event of events) {
          if (event.type === "session") {
            session.width = event.width;
            session.height = event.height;
            session.needsKeyframe = true;
            sendText(session, { t: "session", width: event.width, height: event.height });
            continue;
          }
          if (event.config) {
            session.configPayload = event.payload;
            sendText(session, {
              t: "config",
              width: session.width,
              height: session.height,
            });
            session.client?.sendBinary(
              encodeMirrorFrame(MIRROR_FRAME_CONFIG, event.ptsMicros, event.payload),
            );
            continue;
          }
          const client = session.client;
          if (!client) continue;
          if (client.bufferedAmount > CLIENT_BACKPRESSURE_BYTES * 4) {
            // 观看窗彻底跟不上（积压超 16MB）：断开让它重连，
            // 不让服务端内存与延迟无限涨。
            client.close(1013, "too slow");
            continue;
          }
          if (session.needsKeyframe && !event.keyframe) continue;
          if (!event.keyframe && client.bufferedAmount > CLIENT_BACKPRESSURE_BYTES) {
            // 观看窗消费跟不上：丢 delta 等下一个关键帧，不积压延迟。
            session.needsKeyframe = true;
            continue;
          }
          if (event.keyframe) session.needsKeyframe = false;
          client.sendBinary(encodeMirrorFrame(
            event.keyframe ? MIRROR_FRAME_KEYFRAME : MIRROR_FRAME_DELTA,
            event.ptsMicros,
            event.payload,
          ));
        }
      });
      // 音频路独立异步：先读 4 字节 codec id（采集初始化可能慢，
      // 不设超时、不阻塞画面；禁用/失败只报状态，socket 保持）。
      // 包格式与视频相同（12 字节头），config=OpusHead。
      void (async () => {
        try {
          const codecBytes = await established.audio.readExact(4, 0);
          if (!alive()) return;
          const audioState = parseAudioCodecId(codecBytes.readUInt32BE(0));
          session.audioState = audioState;
          sendText(session, { t: "audio", state: audioState });
          if (audioState === "disabled" || audioState === "error" ||
              audioState === "unknown") {
            return; // 无音频包，画面照常
          }
          const audioParser = new ScrcpyVideoParser();
          established.audio.setDataHandler((chunk) => {
            if (!alive()) return;
            let events;
            try {
              events = audioParser.push(chunk);
            } catch {
              // 音频流损坏只停音频，不影响画面。
              session.audioState = "error";
              sendText(session, { t: "audio", state: "error" });
              established.audio.destroy();
              return;
            }
            for (const event of events) {
              if (event.type !== "packet") continue;
              if (event.payload.length > MAX_AUDIO_PACKET_BYTES) continue;
              if (event.config) {
                session.audioConfigPayload = event.payload;
                session.client?.sendBinary(encodeMirrorFrame(
                  MIRROR_FRAME_AUDIO_CONFIG, event.ptsMicros, event.payload,
                ));
                continue;
              }
              const client = session.client;
              if (!client) continue;
              // 观看窗积压时先丢音频保画面（帧间独立，丢了不扩散）。
              if (client.bufferedAmount > CLIENT_BACKPRESSURE_BYTES) continue;
              session.audioPackets += 1;
              client.sendBinary(encodeMirrorFrame(
                MIRROR_FRAME_AUDIO, event.ptsMicros, event.payload,
              ));
            }
          });
        } catch {
          // audio socket 断开/停流：只报音频不可用，画面照常。
          if (alive() && session.state === "streaming" &&
              session.audioState !== "disabled") {
            session.audioState = "error";
            sendText(session, { t: "audio", state: "error" });
          }
        }
      })();
      established.video.onClose(() => {
        if (alive() && session.state === "streaming") {
          failStream(session, generation, "投屏连接已断开。确认手机还在同一网络后点重连");
        }
      });
    } catch (err) {
      if (alive()) failStream(session, generation, err.message);
    }
  }

  /**
   * 观看窗连上：替换旧观看窗（同一台只推一个窗，后连的赢），
   * 没在推流就启动流；正在推流则补发尺寸+config 并等关键帧出画。
   * 会话不存在返回 false（上层回 404，不凭 WS 凭空建会话）。
   */
  function attach(serial, connection) {
    const session = sessions.get(serial);
    if (!session) return false;
    const previous = session.client;
    session.client = connection;
    if (previous && previous !== connection) previous.close(4000, "replaced");
    connection.onMessage((raw) => {
      if (session.client !== connection) return;
      let message;
      try {
        message = typeof raw === "string" ? JSON.parse(raw) : null;
      } catch {
        return;
      }
      if (!message || typeof message !== "object") return;
      if (message.t === "ping") {
        connection.sendText(JSON.stringify({ t: "pong" }));
        return;
      }
      if (message.t === "restart") {
        if (session.state === "error" || session.state === "prepared") {
          void startStream(session);
        }
        return;
      }
      const bytes = parseClientControl(message, {
        width: session.width,
        height: session.height,
      });
      if (bytes && session.control) session.control.write(bytes);
    });
    connection.onClose(() => {
      if (session.client !== connection) return;
      session.client = null;
      // 观看窗关了只停流，会话保留：切回这台/重开弹窗自动重启流；
      // 显式 stop（主界面停投屏/弹窗停投屏）才注销会话。
      if (session.state === "streaming" || session.state === "starting") {
        void teardownStream(session);
      }
    });
    connection.sendText(JSON.stringify({
      t: "hello",
      serial,
      quality: session.config.quality,
      state: session.state,
    }));
    if (session.state === "streaming") {
      if (session.width > 0) {
        connection.sendText(JSON.stringify({
          t: "session",
          width: session.width,
          height: session.height,
        }));
      }
      if (session.configPayload) {
        connection.sendText(JSON.stringify({
          t: "config",
          width: session.width,
          height: session.height,
        }));
        connection.sendBinary(
          encodeMirrorFrame(MIRROR_FRAME_CONFIG, 0n, session.configPayload),
        );
      }
      // 中途接入补发音频状态+config，前端据此配 AudioDecoder。
      connection.sendText(JSON.stringify({ t: "audio", state: session.audioState }));
      if (session.audioConfigPayload) {
        connection.sendBinary(encodeMirrorFrame(
          MIRROR_FRAME_AUDIO_CONFIG, 0n, session.audioConfigPayload,
        ));
      }
      session.needsKeyframe = true;
      // 中途接入等关键帧：主动请求 IDR，静态画面也不用干等编码器周期。
      try { session.control?.write(buildResetVideoMessage()); } catch { /* 已断等 onClose 收尾 */ }
    } else if (session.state === "prepared" || session.state === "error") {
      void startStream(session);
    }
    return true;
  }

  /** 注销会话并停流；不带 serial 停全部。 */
  async function stop(serial) {
    if (!serial) {
      for (const key of [...sessions.keys()]) await stop(key);
      return;
    }
    const session = sessions.get(serial);
    if (!session) return;
    sessions.delete(serial);
    const client = session.client;
    session.client = null;
    client?.close(1000, "stopped");
    await teardownStream(session);
  }

  return {
    prepare,
    attach,
    stop,
    hasSession: (serial) => sessions.has(serial),
    running: (serial) => (serial ? sessions.has(serial) : sessions.size > 0),
    runningSerials: () => [...sessions.keys()],
    sessionState: (serial) => sessions.get(serial)?.state ?? null,
  };
}
