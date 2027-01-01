/**
 * 自建一体投屏后端单测：jar 解析、control 消息、视频包解析、手写 WS、
 * 假 adb + 假 scrcpy-server 全链路（握手重试/推帧/注入/断开重连/停流）、
 * API 路由与 WS 升级鉴权。不碰真手机。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createApp } from "../server/api.mjs";
import {
  buildKeyMessage,
  buildScrollMessage,
  buildSetClipboardMessage,
  buildTextMessage,
  buildTouchMessage,
  createMirrorStreamManager,
  encodeWsFrame,
  h264PayloadIsKeyframe,
  MIRROR_FRAME_AUDIO,
  MIRROR_FRAME_AUDIO_CONFIG,
  MIRROR_FRAME_CONFIG,
  MIRROR_FRAME_KEYFRAME,
  parseAudioCodecId,
  parseClientControl,
  parseScrcpyVersion,
  resolveScrcpyServerJar,
  scrcpyServerCandidates,
  ScrcpyControlParser,
  ScrcpyVideoParser,
  wsAcceptKey,
  WsFrameParser,
} from "../server/mirror-stream.mjs";

/* ---------------- 夹具 ---------------- */

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "twinlink-mirror-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeTool(dir, name, body) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
  return file;
}

async function waitFor(condition, label, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`等待超时：${label}`);
}

const SPS = Buffer.from([0x67, 0x64, 0x00, 0x28, 0xac, 0xd9]);
const PPS = Buffer.from([0x68, 0xeb, 0xef, 0x20]);
const IDR = Buffer.from([0x65, 0x88, 0x84, 0x00]);
const SLICE = Buffer.from([0x41, 0x9a, 0x22]);
const annexB = (...nals) =>
  Buffer.concat(nals.flatMap((nal) => [Buffer.from([0, 0, 0, 1]), nal]));

function sessionPacket(width, height) {
  const header = Buffer.alloc(12);
  header.writeUInt32BE(0x8000_0000, 0);
  header.writeUInt32BE(width, 4);
  header.writeUInt32BE(height, 8);
  return header;
}

function mediaPacket({ config = false, pts = 0n, payload }) {
  const header = Buffer.alloc(12);
  header.writeBigUInt64BE((config ? 1n << 62n : 0n) | BigInt(pts), 0);
  header.writeUInt32BE(payload.length, 8);
  return Buffer.concat([header, payload]);
}

/** 假手机端 scrcpy-server：按组接受 video/audio/control，握手后推
 * session/config/关键帧 + 音频 codec id/config/包。 */
function startFakePhoneServer({ failPairs = 0, audioCodecId = 0x6f707573 } = {}) {
  const state = {
    pairs: 0,
    controlBytes: Buffer.alloc(0),
    videoSocket: null,
    audioSocket: null,
    controlSocket: null,
    sockets: new Set(),
  };
  let pending = [];
  const server = net.createServer((socket) => {
    state.sockets.add(socket);
    socket.on("close", () => state.sockets.delete(socket));
    socket.on("error", () => {});
    pending.push(socket);
    if (pending.length < 3) return;
    const [video, audio, control] = pending;
    pending = [];
    state.pairs += 1;
    if (state.pairs <= failPairs) {
      // 模拟 server 还没监听时 adb forward 接受后随即断开。
      video.destroy();
      audio.destroy();
      control.destroy();
      return;
    }
    state.videoSocket = video;
    state.audioSocket = audio;
    state.controlSocket = control;
    control.on("data", (chunk) => {
      state.controlBytes = Buffer.concat([state.controlBytes, chunk]);
    });
    const name = Buffer.alloc(64);
    name.write("Demo Phone", "utf8");
    video.write(Buffer.concat([
      Buffer.from([0]), // dummy byte
      name,
      Buffer.from("h264", "ascii"),
      sessionPacket(1080, 2400),
      mediaPacket({ config: true, pts: 0n, payload: annexB(SPS, PPS) }),
      mediaPacket({ pts: 1_000_000n, payload: annexB(IDR) }),
    ]));
    const codecId = Buffer.alloc(4);
    codecId.writeUInt32BE(audioCodecId, 0);
    if (audioCodecId === 0x6f707573) {
      const opusHead = Buffer.alloc(19);
      opusHead.write("OpusHead", "ascii");
      opusHead[8] = 1;
      opusHead[9] = 2;
      opusHead.writeUInt16LE(312, 10);
      opusHead.writeUInt32LE(48_000, 12);
      audio.write(Buffer.concat([
        codecId,
        mediaPacket({ config: true, pts: 0n, payload: opusHead }),
        mediaPacket({ pts: 1_000_000n, payload: Buffer.from([0xf8, 0xff, 0xfe]) }),
      ]));
    } else {
      audio.write(codecId); // 禁用/失败：只有 codec id，无音频包
    }
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        state,
        port: server.address().port,
        sendDelta: () =>
          state.videoSocket?.write(mediaPacket({ pts: 2_000_000n, payload: annexB(SLICE) })),
        sendKeyframe: () =>
          state.videoSocket?.write(mediaPacket({ pts: 3_000_000n, payload: annexB(IDR) })),
        sendClipboard: (text) => {
          const utf8 = Buffer.from(text, "utf8");
          const header = Buffer.alloc(5);
          header[0] = 0;
          header.writeUInt32BE(utf8.length, 1);
          state.controlSocket?.write(Buffer.concat([header, utf8]));
        },
        close: async () => {
          for (const socket of state.sockets) socket.destroy();
          await new Promise((done) => server.close(done));
        },
      });
    });
  });
}

function fakeClient() {
  const client = {
    texts: [],
    binaries: [],
    bufferedAmount: 0,
    closedCode: null,
    messageHandler: null,
    closeHandler: null,
    onMessage(handler) { this.messageHandler = handler; },
    onClose(handler) { this.closeHandler = handler; },
    sendText(text) { this.texts.push(JSON.parse(text)); return true; },
    sendBinary(buffer) { this.binaries.push(buffer); return true; },
    close(code) {
      this.closedCode = code;
      this.closeHandler?.();
    },
    /** 模拟观看窗断开（WS close 事件）。 */
    disconnect() { this.closeHandler?.(); },
  };
  return client;
}

const FAKE_ADB = `
const fs = require("node:fs");
const args = process.argv.slice(2);
if (process.env.FAKE_ADB_LOG) {
  fs.appendFileSync(process.env.FAKE_ADB_LOG, JSON.stringify(args) + "\\n");
}
if (args.includes("forward") && !args.includes("--remove")) {
  console.log(process.env.FAKE_FORWARD_PORT);
} else if (args.includes("shell")) {
  process.on("SIGTERM", () => process.exit(0));
  setInterval(() => {}, 1000);
}
`;

const FAKE_SCRCPY = `
if (process.argv.includes("--version")) {
  console.log("scrcpy 5.2 <https://github.com/Genymobile/scrcpy>");
}
`;

/* ---------------- jar / 版本解析 ---------------- */

test("scrcpy-server jar 候选与解析：随包 tools 优先、显式环境变量、scrcpy 旁", (t) => {
  const dir = makeTempDir(t);
  const toolsDir = path.join(dir, "tools");
  fs.mkdirSync(toolsDir);
  const jar = path.join(toolsDir, "scrcpy-server");
  fs.writeFileSync(jar, "jar");
  assert.equal(resolveScrcpyServerJar({ env: {}, toolsDir }), jar);

  const custom = path.join(dir, "custom", "scrcpy-server.jar");
  fs.mkdirSync(path.dirname(custom));
  fs.writeFileSync(custom, "jar");
  assert.equal(
    resolveScrcpyServerJar({ env: { TWINLINK_SCRCPY_SERVER: custom }, toolsDir }),
    custom,
  );
  // 文件名不对的显式指定不接受（防任意文件被推到手机执行）。
  const evil = path.join(dir, "evil.sh");
  fs.writeFileSync(evil, "x");
  assert.equal(
    resolveScrcpyServerJar({ env: { TWINLINK_SCRCPY_SERVER: evil }, toolsDir: path.join(dir, "none") }),
    null,
  );
  const candidates = scrcpyServerCandidates({
    env: {},
    scrcpyPath: "/opt/homebrew/bin/scrcpy",
    toolsDir,
  });
  assert.ok(candidates.includes(path.normalize("/opt/homebrew/share/scrcpy/scrcpy-server")));
  assert.equal(parseScrcpyVersion("scrcpy 5.2 <https://...>"), "5.2");
  assert.equal(parseScrcpyVersion("没版本"), null);
});

/* ---------------- control 消息 ---------------- */

test("control 消息布局与 Mac 版一致", () => {
  const key = buildKeyMessage(4, 0);
  assert.equal(key.length, 14);
  assert.deepEqual([...key.subarray(0, 2)], [0, 0]);
  assert.equal(key.readInt32BE(2), 4);

  const touch = buildTouchMessage({ action: 0, x: 100, y: 200, width: 1080, height: 2400 });
  assert.equal(touch.length, 32);
  assert.deepEqual([...touch.subarray(0, 2)], [2, 0]);
  assert.equal(touch.readBigInt64BE(2), -1n);
  assert.equal(touch.readInt32BE(10), 100);
  assert.equal(touch.readInt32BE(14), 200);
  assert.equal(touch.readUInt16BE(18), 1080);
  assert.equal(touch.readUInt16BE(22), 0xffff);
  const up = buildTouchMessage({ action: 1, x: 0, y: 0, width: 1080, height: 2400 });
  assert.equal(up.readUInt16BE(22), 0);
  assert.equal(up.readInt32BE(28), 0);

  const scroll = buildScrollMessage({ x: 10, y: 20, width: 1080, height: 2400, dx: 0.5, dy: -2 });
  assert.equal(scroll.length, 21);
  assert.equal(scroll[0], 3);
  assert.equal(scroll.readInt16BE(13), Math.round(0.5 * 32_767));
  assert.equal(scroll.readInt16BE(15), -32_767); // 钳到 -1

  const text = buildTextMessage("你好");
  assert.equal(text[0], 1);
  assert.equal(text.readUInt32BE(1), Buffer.byteLength("你好"));
  assert.equal(text.subarray(5).toString("utf8"), "你好");

  const clip = buildSetClipboardMessage("abc", { paste: true, sequence: 7n });
  assert.equal(clip[0], 9);
  assert.equal(clip.readBigUInt64BE(1), 7n);
  assert.equal(clip[9], 1);
  assert.equal(clip.readUInt32BE(10), 3);
});

test("前端控制 JSON 校验：钳坐标、拒绝非法", () => {
  const size = { width: 1080, height: 2400 };
  const touch = parseClientControl({ t: "touch", action: 0, x: 99999, y: -5 }, size);
  assert.equal(touch.readInt32BE(10), 1079);
  assert.equal(touch.readInt32BE(14), 0);
  assert.equal(parseClientControl({ t: "touch", action: 9, x: 0, y: 0 }, size), null);
  assert.equal(parseClientControl({ t: "touch", action: 0, x: 0, y: 0 }, { width: 0, height: 0 }), null);
  assert.equal(parseClientControl({ t: "key", code: 1001 }, size), null);
  const key = parseClientControl({ t: "key", code: 3 }, size);
  assert.equal(key.length, 28); // 按下+抬起
  assert.equal(parseClientControl({ t: "text", text: "" }, size), null);
  assert.equal(parseClientControl({ t: "nope" }, size), null);
  assert.equal(parseClientControl(null, size), null);
});

/* ---------------- 视频/control 包解析 ---------------- */

test("视频包解析：session/config/关键帧/delta，任意分片", () => {
  const parser = new ScrcpyVideoParser();
  const stream = Buffer.concat([
    sessionPacket(1080, 2400),
    mediaPacket({ config: true, pts: 0n, payload: annexB(SPS, PPS) }),
    mediaPacket({ pts: 1_500_000n, payload: annexB(IDR) }),
    mediaPacket({ pts: 1_533_333n, payload: annexB(SLICE) }),
  ]);
  const events = [];
  for (let i = 0; i < stream.length; i += 7) {
    events.push(...parser.push(stream.subarray(i, i + 7)));
  }
  assert.deepEqual(events[0], { type: "session", width: 1080, height: 2400 });
  assert.equal(events[1].config, true);
  assert.equal(events[2].keyframe, true);
  assert.equal(events[2].ptsMicros, 1_500_000n);
  assert.equal(events[3].keyframe, false);
  assert.ok(h264PayloadIsKeyframe(annexB(SPS, IDR)));
  assert.ok(!h264PayloadIsKeyframe(annexB(SLICE)));
  assert.throws(
    () => new ScrcpyVideoParser().push(mediaPacket({ payload: Buffer.alloc(0) }).subarray(0, 12).fill(0xff, 8)),
    /长度非法/,
  );
});

test("control 回程解析：剪贴板消息", () => {
  const parser = new ScrcpyControlParser();
  const utf8 = Buffer.from("手机复制的", "utf8");
  const header = Buffer.alloc(5);
  header.writeUInt32BE(utf8.length, 1);
  const events = [
    ...parser.push(header.subarray(0, 3)),
    ...parser.push(Buffer.concat([header.subarray(3), utf8])),
  ];
  assert.deepEqual(events, [{ type: "clipboard", text: "手机复制的" }]);
});

/* ---------------- 手写 WebSocket ---------------- */

test("WS accept key 与帧编解码（掩码/分片/大帧/超限）", () => {
  // RFC 6455 示例向量
  assert.equal(wsAcceptKey("dGhlIHNhbXBsZSBub25jZQ=="), "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");

  const parser = new WsFrameParser();
  const masked = encodeWsFrame('{"t":"ping"}', 1, { mask: Buffer.from([1, 2, 3, 4]) });
  const frames = parser.push(masked);
  assert.equal(frames[0].opcode, 1);
  assert.equal(frames[0].payload.toString("utf8"), '{"t":"ping"}');

  // 分片：fin=0 文本帧 + 续帧
  const fragParser = new WsFrameParser();
  const first = Buffer.from(encodeWsFrame("hel", 1, { mask: Buffer.from([0, 0, 0, 0]) }));
  first[0] = 0x01; // fin=0, opcode=1
  const second = Buffer.from(encodeWsFrame("lo", 0, { mask: Buffer.from([0, 0, 0, 0]) }));
  assert.deepEqual(fragParser.push(first), []);
  const joined = fragParser.push(second);
  assert.equal(joined[0].payload.toString("utf8"), "hello");

  // 126/127 长度档
  const bigParser = new WsFrameParser();
  const medium = encodeWsFrame(Buffer.alloc(300, 7), 2);
  assert.equal(bigParser.push(medium)[0].payload.length, 300);
  const large = encodeWsFrame(Buffer.alloc(70_000, 7), 2);
  assert.equal(bigParser.push(large)[0].payload.length, 70_000);

  // 超限消息拒绝
  const smallParser = new WsFrameParser({ maxMessageBytes: 10 });
  assert.throws(() => smallParser.push(encodeWsFrame(Buffer.alloc(20), 2)), /太大了/);
});

/* ---------------- 全链路：假 adb + 假 server ---------------- */

test("全链路：握手重试、推帧、注入、剪贴板、断开保留会话、重连、停流", async (t) => {
  const dir = makeTempDir(t);
  const phone = await startFakePhoneServer({ failPairs: 2 });
  t.after(() => phone.close());
  const logFile = path.join(dir, "adb.log");
  const adb = makeFakeTool(dir, "adb", FAKE_ADB);
  const scrcpy = makeFakeTool(dir, "scrcpy", FAKE_SCRCPY);
  const jar = path.join(dir, "scrcpy-server");
  fs.writeFileSync(jar, "jar");
  const manager = createMirrorStreamManager({
    env: {
      ...process.env,
      FAKE_ADB_LOG: logFile,
      FAKE_FORWARD_PORT: String(phone.port),
      TWINLINK_SCRCPY_SERVER: jar,
    },
    logger: { log() {} },
    handshakeAttempts: 20,
    handshakeDelayMs: 20,
  });
  t.after(() => manager.stop());

  const serial = "192.168.1.10:37123";
  await manager.prepare({ serial, quality: "流畅", adbPath: adb, scrcpyPath: scrcpy });
  assert.equal(manager.running(serial), true);
  assert.equal(manager.sessionState(serial), "prepared");

  const client = fakeClient();
  assert.equal(manager.attach(serial, client), true);
  assert.equal(manager.attach("没登记的", fakeClient()), false);
  await waitFor(
    () => client.binaries.some((b) => b[0] === MIRROR_FRAME_KEYFRAME),
    "关键帧推到观看窗",
  );
  assert.ok(phone.state.pairs >= 3, "前两对握手失败后重试成功");
  assert.ok(client.texts.some((m) => m.t === "hello"));
  assert.ok(client.texts.some((m) => m.t === "ready" && m.deviceName === "Demo Phone"));
  assert.ok(client.texts.some((m) => m.t === "session" && m.width === 1080 && m.height === 2400));
  assert.ok(client.binaries.some((b) => b[0] === MIRROR_FRAME_CONFIG));
  // 音频路：状态 opus + config(OpusHead) + 音频包都转发到观看窗
  await waitFor(
    () => client.binaries.some((b) => b[0] === MIRROR_FRAME_AUDIO),
    "音频包推到观看窗",
  );
  assert.ok(client.texts.some((m) => m.t === "audio" && m.state === "opus"));
  const audioConfig = client.binaries.find((b) => b[0] === MIRROR_FRAME_AUDIO_CONFIG);
  assert.equal(audioConfig.subarray(9, 17).toString("ascii"), "OpusHead");
  const audioPacket = client.binaries.find((b) => b[0] === MIRROR_FRAME_AUDIO);
  assert.equal(audioPacket.readBigUInt64BE(1), 1_000_000n);
  const keyframe = client.binaries.find((b) => b[0] === MIRROR_FRAME_KEYFRAME);
  assert.equal(keyframe.readBigUInt64BE(1), 1_000_000n);
  assert.equal(manager.sessionState(serial), "streaming");

  // 注入：触摸 + 按键 + 文本到 control socket
  client.messageHandler(JSON.stringify({ t: "touch", action: 0, x: 100, y: 200 }));
  client.messageHandler(JSON.stringify({ t: "key", code: 4 }));
  client.messageHandler(JSON.stringify({ t: "text", text: "hi" }));
  await waitFor(() => phone.state.controlBytes.length >= 32 + 28 + 7, "control 注入字节");
  assert.equal(phone.state.controlBytes[0], 2);
  assert.equal(phone.state.controlBytes[32], 0);

  // 手机剪贴板回程推给观看窗
  phone.sendClipboard("手机复制的");
  await waitFor(
    () => client.texts.some((m) => m.t === "clipboard" && m.text === "手机复制的"),
    "剪贴板回程",
  );

  await waitFor(
    () => fs.readFileSync(logFile, "utf8").includes("com.genymobile.scrcpy.Server 5.2"),
    "server 启动参数版本与 jar 同口径",
  );

  // 观看窗断开：停流但会话保留（多开切回/重开弹窗可重启流）
  client.disconnect();
  await waitFor(() => manager.sessionState(serial) === "prepared", "断开后会话保留");
  assert.equal(manager.running(serial), true);
  await waitFor(
    () => fs.readFileSync(logFile, "utf8").includes('"--remove"'),
    "停流移除 adb forward",
  );
  const adbLog = fs.readFileSync(logFile, "utf8");
  assert.ok(
    adbLog.includes("audio=true audio_codec=opus audio_bit_rate=128000"),
    "server 参数开音频 Opus",
  );
  assert.ok(adbLog.includes('"push"'), "推过 server jar");
  assert.ok(adbLog.includes("com.genymobile.scrcpy.Server 5.2"), "server 版本与 jar 同口径");

  // 重连观看窗：流重启出画
  const client2 = fakeClient();
  manager.attach(serial, client2);
  await waitFor(
    () => client2.binaries.some((b) => b[0] === MIRROR_FRAME_KEYFRAME),
    "重连后关键帧",
  );

  // 显式 stop 注销会话并关观看窗
  await manager.stop(serial);
  assert.equal(manager.running(serial), false);
  assert.equal(client2.closedCode, 1000);
});

test("prepare 校验：无 jar / 坏 serial / 坏画质同步报错", async (t) => {
  const dir = makeTempDir(t);
  const adb = makeFakeTool(dir, "adb", FAKE_ADB);
  const manager = createMirrorStreamManager({
    env: { PATH: "", TWINLINK_TOOLS_DIR: path.join(dir, "none") },
    logger: { log() {} },
    toolsDir: path.join(dir, "none"),
  });
  await assert.rejects(
    manager.prepare({ serial: "192.168.1.10:37123", quality: "流畅", adbPath: adb }),
    /scrcpy-server/,
  );
  await assert.rejects(
    manager.prepare({ serial: "-evil", quality: "流畅", adbPath: adb }),
    /serial 不合法/,
  );
  await assert.rejects(
    manager.prepare({ serial: "192.168.1.10:37123", quality: "超清", adbPath: adb }),
    /画质档位不合法/,
  );
});

/* ---------------- API 路由 + WS 升级鉴权 ---------------- */

function rawWsUpgrade(port, requestPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: "127.0.0.1", port }, () => {
      socket.write(
        `GET ${requestPath} HTTP/1.1\r\nhost: 127.0.0.1:${port}\r\n` +
          "upgrade: websocket\r\nconnection: Upgrade\r\n" +
          "sec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
          "sec-websocket-version: 13\r\n" +
          Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join("") +
          "\r\n",
      );
    });
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const split = buffer.indexOf("\r\n\r\n");
      if (split >= 0) {
        resolve({
          socket,
          head: buffer.subarray(0, split).toString("utf8"),
          rest: buffer.subarray(split + 4),
        });
      }
    });
    socket.on("error", reject);
    setTimeout(() => reject(new Error("升级响应超时")), 5_000).unref?.();
  });
}

test("API：mirror/start 登记、running 合并、stop 双停、WS 鉴权", async (t) => {
  const dir = makeTempDir(t);
  const dirs = {
    desktop: path.join(dir, "Desktop"),
    downloads: path.join(dir, "Downloads"),
    cache: path.join(dir, "cache"),
  };
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
  const calls = [];
  const mirrorStream = {
    async prepare(options) {
      calls.push(["prepare", options.serial]);
      return { ok: true, serial: options.serial };
    },
    async stop(serial) { calls.push(["mirror-stop", serial]); },
    hasSession: (serial) => serial === "embed-1",
    running: () => true,
    runningSerials: () => ["embed-1"],
    attach(serial, connection) {
      calls.push(["attach", serial]);
      connection.onMessage((raw) => {
        if (JSON.parse(raw).t === "ping") {
          connection.sendText(JSON.stringify({ t: "pong" }));
        }
      });
      connection.sendText(JSON.stringify({ t: "hello", serial }));
      return true;
    },
  };
  const scrcpy = {
    async start() {},
    async stop(serial) { calls.push(["scrcpy-stop", serial]); },
    running: () => false,
    runningSerials: () => ["native-1"],
  };
  const app = createApp({
    dirs,
    auth: { lan: true, token: "123456", generated: false },
    logger: { log() {} },
    mirrorStream,
    scrcpy,
    distDir: dir,
  });
  const address = await app.listen(0, "127.0.0.1");
  t.after(() => app.close());
  const base = `http://127.0.0.1:${address.port}`;
  const authHeaders = { "x-twinlink-token": "123456", "content-type": "application/json" };

  // 无访问码：API 与 WS 都不放行（LAN 不暴露未授权流）
  const noAuth = await fetch(`${base}/api/mirror/running`);
  assert.equal(noAuth.status, 401);
  const wsNoAuth = await rawWsUpgrade(address.port, "/api/mirror/stream?serial=embed-1");
  assert.match(wsNoAuth.head, /401/);
  wsNoAuth.socket.destroy();

  const started = await fetch(`${base}/api/mirror/start`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ serial: "embed-1", quality: "流畅" }),
  });
  assert.equal(started.status, 200);
  assert.deepEqual(calls[0], ["prepare", "embed-1"]);
  assert.deepEqual(calls[1], ["scrcpy-stop", "embed-1"]); // 切自建停同台原生

  const running = await (await fetch(`${base}/api/scrcpy/running`, {
    headers: { "x-twinlink-token": "123456" },
  })).json();
  assert.deepEqual(new Set(running.serials), new Set(["native-1", "embed-1"]));

  // 没登记的 serial 即使带码也不推流
  const wsUnknown = await rawWsUpgrade(
    address.port,
    "/api/mirror/stream?serial=nope&token=123456",
  );
  assert.match(wsUnknown.head, /404/);
  wsUnknown.socket.destroy();

  // 带码 + 已登记：101 升级，收 hello，ping 回 pong（掩码帧）
  const ws = await rawWsUpgrade(
    address.port,
    "/api/mirror/stream?serial=embed-1&token=123456",
  );
  assert.match(ws.head, /101/);
  assert.match(ws.head, /sec-websocket-accept: s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=/);
  const parser = new WsFrameParser();
  const received = [];
  if (ws.rest.length) received.push(...parser.push(ws.rest));
  ws.socket.on("data", (chunk) => received.push(...parser.push(chunk)));
  ws.socket.write(encodeWsFrame('{"t":"ping"}', 1, { mask: Buffer.from([9, 8, 7, 6]) }));
  await waitFor(
    () => received.some((f) => f.payload.toString("utf8").includes("pong")),
    "WS pong",
  );
  assert.ok(received.some((f) => f.payload.toString("utf8").includes("hello")));
  ws.socket.destroy();

  const stopped = await fetch(`${base}/api/scrcpy/stop`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ serial: "embed-1" }),
  });
  assert.equal(stopped.status, 200);
  assert.ok(calls.some(([name]) => name === "mirror-stop"));
});

/* ---------------- 2027-01-01 网页真机补测回归 ---------------- */

test("scid 掩符号位：随机值恒落在有符号 int 范围（server parseInt 不溢出）", async () => {
  const { formatScid, randomScid, buildResetVideoMessage } = await import(
    "../server/mirror-stream.mjs"
  );
  assert.equal(formatScid(0xdeadbeef), "5eadbeef");
  assert.equal(formatScid(0), "00000001");
  assert.equal(formatScid(0x06abde6d), "06abde6d");
  for (let i = 0; i < 2000; i += 1) {
    const scid = randomScid();
    assert.match(scid, /^[0-9a-f]{8}$/);
    assert.ok(Number.parseInt(scid, 16) <= 0x7fff_ffff, scid);
    assert.ok(Number.parseInt(scid, 16) > 0, scid);
  }
  assert.deepEqual([...buildResetVideoMessage()], [17]);
});

test("视频包 PTS 掩 bit61 关键帧标志（不溢出 WebCodecs timestamp）", () => {
  const payload = Buffer.from([0, 0, 0, 1, 0x65, 0x88, 0x80]);
  const header = Buffer.alloc(12);
  header.writeBigUInt64BE((1n << 61n) | 123_456n, 0);
  header.writeUInt32BE(payload.length, 8);
  const events = new ScrcpyVideoParser().push(Buffer.concat([header, payload]));
  assert.equal(events.length, 1);
  assert.equal(events[0].keyframe, true);
  assert.equal(events[0].ptsMicros, 123_456n);
});

test("audio codec id 解析：禁用/失败/编码/未知", () => {
  assert.equal(parseAudioCodecId(0), "disabled");
  assert.equal(parseAudioCodecId(1), "error");
  assert.equal(parseAudioCodecId(0x6f707573), "opus");
  assert.equal(parseAudioCodecId(0x00616163), "aac");
  assert.equal(parseAudioCodecId(0x00726177), "raw");
  assert.equal(parseAudioCodecId(0xdeadbeef), "unknown");
});

test("音频禁用（安卓 <11）不影响画面：报 disabled 且关键帧照常", async (t) => {
  const dir = makeTempDir(t);
  const phone = await startFakePhoneServer({ audioCodecId: 0 });
  t.after(() => phone.close());
  const adb = makeFakeTool(dir, "adb", FAKE_ADB);
  const scrcpy = makeFakeTool(dir, "scrcpy", FAKE_SCRCPY);
  const jar = path.join(dir, "scrcpy-server");
  fs.writeFileSync(jar, "jar");
  const manager = createMirrorStreamManager({
    env: {
      ...process.env,
      FAKE_FORWARD_PORT: String(phone.port),
      TWINLINK_SCRCPY_SERVER: jar,
    },
    logger: { log() {} },
    handshakeAttempts: 20,
    handshakeDelayMs: 20,
  });
  t.after(() => manager.stop());
  const serial = "192.168.1.11:37123";
  await manager.prepare({ serial, quality: "流畅", adbPath: adb, scrcpyPath: scrcpy });
  const client = fakeClient();
  manager.attach(serial, client);
  await waitFor(
    () => client.binaries.some((b) => b[0] === MIRROR_FRAME_KEYFRAME),
    "音频禁用时关键帧仍推到观看窗",
  );
  await waitFor(
    () => client.texts.some((m) => m.t === "audio" && m.state === "disabled"),
    "音频 disabled 状态",
  );
  assert.equal(manager.sessionState(serial), "streaming");
  assert.ok(!client.binaries.some((b) => b[0] === MIRROR_FRAME_AUDIO));
  await manager.stop(serial);
});
